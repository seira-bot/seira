//! The command loop: it reads the commands of the server, hands them to a [`Backend`] and writes the
//! events that answer them. It opens no network port.

use std::collections::HashSet;
use std::future::poll_fn;
use std::io::{BufRead, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::pin::pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::Poll;
use std::thread;

use serde::Serialize;
use tokio::sync::{Semaphore, mpsc};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::ack::{Gate, Unconfirmed};
use crate::backend::{Backend, BackendError, Code};
use crate::command::{Command, LinkCode, LinkQr, Logout, OpaqueId, Phone};
use crate::event::{Event, ResultError, State};
use crate::stdio::{FrameError, FrameReader, FrameWriter};

/// How many commands run at the same time. One more gets the result `rate_limited`.
pub const MAX_IN_FLIGHT: usize = 16;

pub struct Engine<B, W> {
    backend: Arc<B>,
    output: FrameWriter<W>,
    gate: Gate,
    stop: CancellationToken,
    free: Arc<Semaphore>,
    busy: Numbers,
}

impl<B, W> Engine<B, W>
where
    B: Backend + 'static,
    W: Write + Send + 'static,
{
    /// Writes `hello` to `output`.
    pub fn start(backend: Arc<B>, output: W) -> Result<Arc<Self>, FrameError> {
        Ok(Arc::new(Self {
            backend,
            output: FrameWriter::start(output)?,
            gate: Gate::default(),
            stop: CancellationToken::new(),
            free: Arc::new(Semaphore::new(MAX_IN_FLIGHT)),
            busy: Numbers::default(),
        }))
    }

    /// Sends an event that carries `eid` and waits until the server has stored it.
    ///
    /// `Ok` is the only result that permits a confirmation to WhatsApp.
    pub async fn deliver(
        &self,
        number: &str,
        eid: &str,
        event: &impl Serialize,
    ) -> Result<(), Unconfirmed> {
        let delivery = self.gate.deliver(number, eid, || self.write(event));
        self.stop
            .run_until_cancelled(delivery)
            .await
            .unwrap_or(Err(Unconfirmed::Stopped))
    }

    /// Runs the commands in `input` until `shutdown` or the end of the input, once for each engine.
    ///
    /// The first frame that breaks the contract and the first event that cannot be written end it
    /// with an error. In every case it cancels the commands that still run and waits for them; they
    /// get no result.
    pub async fn serve(
        self: &Arc<Self>,
        input: impl BufRead + Send + 'static,
    ) -> Result<(), FrameError> {
        let mut commands = JoinSet::new();
        let end = self.read_commands(read_frames(input), &mut commands).await;
        let output_failed = self.stop.is_cancelled();
        self.stop.cancel();
        while commands.join_next().await.is_some() {}
        if output_failed {
            return Err(FrameError::Write);
        }
        end
    }

    async fn read_commands(
        self: &Arc<Self>,
        mut frames: mpsc::Receiver<Result<String, FrameError>>,
        commands: &mut JoinSet<()>,
    ) -> Result<(), FrameError> {
        while let Some(Some(frame)) = self.stop.run_until_cancelled(frames.recv()).await {
            while commands.try_join_next().is_some() {}
            match Command::parse(&frame?)? {
                Command::Shutdown => break,
                Command::Stored(answer) => {
                    self.gate.resolve(
                        answer.number.as_str(),
                        answer.event.as_str(),
                        answer.outcome,
                    );
                }
                Command::LinkQr(LinkQr { id, number, .. }) => {
                    self.link(commands, id, number, Link::Qr);
                }
                Command::LinkCode(LinkCode {
                    id, number, phone, ..
                }) => self.link(commands, id, number, Link::Code(phone)),
                Command::Logout(Logout { id, number, .. }) => self.logout(commands, id, number),
                // The backend cannot do these yet.
                Command::Send(command) => {
                    self.fail(&command.id, &command.number, ResultError::Failed)
                }
                Command::Revoke(command) => {
                    self.fail(&command.id, &command.number, ResultError::Failed)
                }
                Command::Typing(command) => {
                    self.fail(&command.id, &command.number, ResultError::Failed)
                }
                Command::HistoryRequest(command) => {
                    self.fail(&command.id, &command.number, ResultError::Failed)
                }
            }
        }
        Ok(())
    }

    fn link(
        self: &Arc<Self>,
        commands: &mut JoinSet<()>,
        id: OpaqueId,
        number: OpaqueId,
        how: Link,
    ) {
        let Ok(free) = Arc::clone(&self.free).try_acquire_owned() else {
            return self.fail(&id, &number, ResultError::RateLimited);
        };
        let Some(only) = OneCommand::begin(&self.busy, &number) else {
            return self.fail(&id, &number, ResultError::Rejected);
        };
        let engine = Arc::clone(self);
        commands.spawn(async move {
            let result = caught(engine.run_link(&id, &number, how)).await;
            drop((only, free));
            engine.finish(&id, &number, result);
        });
    }

    async fn run_link(
        &self,
        id: &OpaqueId,
        number: &OpaqueId,
        how: Link,
    ) -> Result<(), BackendError> {
        let (id, number) = (id.as_str(), number.as_str());
        let stop = self.stop.clone();
        self.emit(&Event::Status {
            number,
            state: State::Pairing,
            until: None,
        });
        match how {
            Link::Qr => {
                let on_code = |code: Code| {
                    self.emit(&Event::Qr {
                        id,
                        number,
                        code: code.value(),
                        expires_in: code.expires_in_secs(),
                    });
                };
                self.backend.link_qr(stop, number, on_code).await?;
            }
            Link::Code(phone) => {
                let on_code = |code: Code| {
                    self.emit(&Event::PairCode {
                        id,
                        number,
                        code: code.value(),
                        expires_in: code.expires_in_secs(),
                    });
                };
                self.backend
                    .link_code(stop, number, phone.as_str(), on_code)
                    .await?;
            }
        }
        self.emit(&Event::Status {
            number,
            state: State::Connected,
            until: None,
        });
        Ok(())
    }

    fn logout(self: &Arc<Self>, commands: &mut JoinSet<()>, id: OpaqueId, number: OpaqueId) {
        let Ok(free) = Arc::clone(&self.free).try_acquire_owned() else {
            return self.fail(&id, &number, ResultError::RateLimited);
        };
        let Some(only) = OneCommand::begin(&self.busy, &number) else {
            return self.fail(&id, &number, ResultError::Rejected);
        };
        let engine = Arc::clone(self);
        commands.spawn(async move {
            let logout = async {
                let stop = engine.stop.clone();
                engine.backend.logout(stop, number.as_str()).await
            };
            let result = caught(logout).await;
            drop((only, free));
            engine.finish(&id, &number, result);
        });
    }

    fn finish(&self, id: &OpaqueId, number: &OpaqueId, result: Result<(), BackendError>) {
        if self.stop.is_cancelled() {
            return;
        }
        match result {
            Ok(()) => self.emit(&Event::Result {
                id: id.as_str(),
                number: number.as_str(),
                ok: true,
                error: None,
            }),
            Err(error) => self.fail(id, number, error.into()),
        }
    }

    fn fail(&self, id: &OpaqueId, number: &OpaqueId, error: ResultError) {
        self.emit(&Event::Result {
            id: id.as_str(),
            number: number.as_str(),
            ok: false,
            error: Some(error),
        });
    }

    fn emit(&self, event: &Event<'_>) {
        // A failed write has stopped the engine, and `serve` returns the error.
        let _ = self.write(event);
    }

    /// Writes one event. The server cannot hear this process after a failed write, so that stops it.
    fn write(&self, event: &impl Serialize) -> Result<(), FrameError> {
        let written = may_block(|| self.output.write_frame(event));
        if written == Err(FrameError::Write) {
            self.stop.cancel();
        }
        written
    }
}

/// Runs a write that blocks while the server does not read. On a runtime with more threads the other
/// tasks of this thread go on, so the connections to WhatsApp stay alive.
fn may_block<T>(write: impl FnOnce() -> T) -> T {
    #[cfg(feature = "client")]
    {
        use tokio::runtime::{Handle, RuntimeFlavor};
        let flavor = Handle::try_current().map(|runtime| runtime.runtime_flavor());
        if matches!(flavor, Ok(RuntimeFlavor::MultiThread)) {
            return tokio::task::block_in_place(write);
        }
    }
    write()
}

enum Link {
    Qr,
    Code(Phone),
}

type Numbers = Arc<Mutex<HashSet<OpaqueId>>>;

/// The only link or logout of a number. Another can begin when this is dropped.
struct OneCommand {
    busy: Numbers,
    number: OpaqueId,
}

impl OneCommand {
    fn begin(busy: &Numbers, number: &OpaqueId) -> Option<Self> {
        lock(busy).insert(number.clone()).then(|| Self {
            busy: Arc::clone(busy),
            number: number.clone(),
        })
    }
}

impl Drop for OneCommand {
    fn drop(&mut self) {
        lock(&self.busy).remove(&self.number);
    }
}

fn lock(busy: &Numbers) -> MutexGuard<'_, HashSet<OpaqueId>> {
    busy.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Turns a panic of the backend into a failure, so the command still gets its result.
async fn caught(
    command: impl Future<Output = Result<(), BackendError>>,
) -> Result<(), BackendError> {
    let mut command = pin!(command);
    poll_fn(|cx| {
        catch_unwind(AssertUnwindSafe(|| command.as_mut().poll(cx)))
            .unwrap_or(Poll::Ready(Err(BackendError::Failed)))
    })
    .await
}

/// Reads frames on a thread of its own, because a read from a pipe blocks and cannot be cancelled.
/// The thread ends with the input, or with the first frame after the receiver is gone.
fn read_frames(input: impl BufRead + Send + 'static) -> mpsc::Receiver<Result<String, FrameError>> {
    let (sender, frames) = mpsc::channel(1);
    thread::spawn(move || {
        let mut reader = FrameReader::new(input);
        while let Some(frame) = reader.read_frame().transpose() {
            let failed = frame.is_err();
            if sender.blocking_send(frame).is_err() || failed {
                break;
            }
        }
    });
    frames
}

//! The command loop: it reads the commands of the server, hands them to a [`Backend`] and writes the
//! events that answer them. It opens no network port.

use std::collections::HashMap;
use std::future::poll_fn;
use std::io::{BufRead, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::pin::{Pin, pin};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::Poll;
use std::thread;

use serde::Serialize;
use tokio::sync::{Semaphore, mpsc};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::ack::{Gate, Unconfirmed};
use crate::backend::{Backend, BackendError, Code, Events};
use crate::command::{Command, LinkCode, LinkQr, Logout, MessageId, OpaqueId, Phone};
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
    /// get no result. The numbers that the server names are connected while it runs.
    pub async fn serve(
        self: &Arc<Self>,
        input: impl BufRead + Send + 'static,
    ) -> Result<(), FrameError> {
        let mut commands = JoinSet::new();
        self.backend
            .start(Arc::clone(self) as Arc<dyn Events>)
            .await;
        let end = self.read_commands(read_frames(input), &mut commands).await;
        let output_failed = self.stop.is_cancelled();
        self.stop.cancel();
        while commands.join_next().await.is_some() {}
        self.backend.stop().await;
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
                Command::Numbers(list) => self.backend.serve_only(list.numbers).await,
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
                Command::Send(command) => {
                    let (id, number) = (command.id.clone(), command.number.clone());
                    self.spawn(commands, id, number, |backend, cancel| async move {
                        backend.send(cancel, &command).await.map(Some)
                    });
                }
                Command::Revoke(command) => {
                    let (id, number) = (command.id.clone(), command.number.clone());
                    self.spawn(commands, id, number, |backend, cancel| async move {
                        backend.revoke(cancel, &command).await.map(|()| None)
                    });
                }
                Command::Typing(command) => {
                    let (id, number) = (command.id.clone(), command.number.clone());
                    self.spawn(commands, id, number, |backend, cancel| async move {
                        backend.typing(cancel, &command).await.map(|()| None)
                    });
                }
                Command::Download(command) => {
                    let (id, number) = (command.id.clone(), command.number.clone());
                    self.spawn(commands, id, number, |backend, cancel| async move {
                        backend.download(cancel, &command).await.map(|()| None)
                    });
                }
                Command::HistoryRequest(command) => {
                    let (id, number) = (command.id.clone(), command.number.clone());
                    self.spawn(commands, id, number, |backend, cancel| async move {
                        backend
                            .history_request(cancel, &command)
                            .await
                            .map(|()| None)
                    });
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
        let stop = self.stop.child_token();
        let Ok(only) = OneCommand::begin(&self.busy, &number, Some(stop.clone())) else {
            return self.fail(&id, &number, ResultError::Rejected);
        };
        let engine = Arc::clone(self);
        commands.spawn(async move {
            let result = caught(engine.run_link(stop, &id, &number, how)).await;
            drop((only, free));
            engine.finish(&id, &number, result.map(|()| None));
        });
    }

    async fn run_link(
        &self,
        stop: CancellationToken,
        id: &OpaqueId,
        number: &OpaqueId,
        how: Link,
    ) -> Result<(), BackendError> {
        let (id, number) = (id.as_str(), number.as_str());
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

    /// A link of the number that still runs is cancelled first, so its code links nothing any more.
    fn logout(self: &Arc<Self>, commands: &mut JoinSet<()>, id: OpaqueId, number: OpaqueId) {
        let Ok(free) = Arc::clone(&self.free).try_acquire_owned() else {
            return self.fail(&id, &number, ResultError::RateLimited);
        };
        let mut begun = OneCommand::begin(&self.busy, &number, None);
        if matches!(&begun, Err(Running { link: None, .. })) {
            return self.fail(&id, &number, ResultError::Rejected);
        }
        let engine = Arc::clone(self);
        commands.spawn(async move {
            let only = loop {
                match begun {
                    Ok(only) => break only,
                    Err(Running {
                        link: Some(link),
                        ended,
                    }) => {
                        link.cancel();
                        ended.cancelled().await;
                    }
                    Err(Running { link: None, .. }) => {
                        return engine.fail(&id, &number, ResultError::Rejected);
                    }
                }
                begun = OneCommand::begin(&engine.busy, &number, None);
            };
            let logout = async {
                let stop = engine.stop.clone();
                engine.backend.logout(stop, number.as_str()).await
            };
            let result = caught(logout).await;
            drop((only, free));
            engine.finish(&id, &number, result.map(|()| None));
        });
    }

    /// Runs a command that works on one chat. A number can have more of them at the same time.
    fn spawn<F>(
        self: &Arc<Self>,
        commands: &mut JoinSet<()>,
        id: OpaqueId,
        number: OpaqueId,
        work: impl FnOnce(Arc<B>, CancellationToken) -> F,
    ) where
        F: Future<Output = Result<Option<MessageId>, BackendError>> + Send + 'static,
    {
        let Ok(free) = Arc::clone(&self.free).try_acquire_owned() else {
            return self.fail(&id, &number, ResultError::RateLimited);
        };
        let work = work(Arc::clone(&self.backend), self.stop.clone());
        let engine = Arc::clone(self);
        commands.spawn(async move {
            let result = caught(work).await;
            drop(free);
            engine.finish(&id, &number, result);
        });
    }

    fn finish(
        &self,
        id: &OpaqueId,
        number: &OpaqueId,
        result: Result<Option<MessageId>, BackendError>,
    ) {
        if self.stop.is_cancelled() {
            return;
        }
        match result {
            Ok(message) => self.emit(&Event::Result {
                id: id.as_str(),
                number: number.as_str(),
                ok: true,
                error: None,
                message: message.as_ref(),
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
            message: None,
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

impl<B, W> Events for Engine<B, W>
where
    B: Backend + 'static,
    W: Write + Send + 'static,
{
    fn emit(&self, event: &Event<'_>) {
        self.emit(event);
    }

    fn deliver<'a>(
        &'a self,
        number: &'a str,
        eid: &'a str,
        event: &'a Event<'a>,
    ) -> Pin<Box<dyn Future<Output = Result<(), Unconfirmed>> + Send + 'a>> {
        Box::pin(self.deliver(number, eid, event))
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

type Numbers = Arc<Mutex<HashMap<OpaqueId, Running>>>;

/// The link or logout that a number has now.
#[derive(Clone)]
struct Running {
    /// Cancels a link. A logout has none.
    link: Option<CancellationToken>,
    /// Cancelled when the command has ended.
    ended: CancellationToken,
}

/// The only link or logout of a number. Another can begin when this is dropped.
struct OneCommand {
    busy: Numbers,
    number: OpaqueId,
}

impl OneCommand {
    /// Gives the command that the number already has when it has one.
    fn begin(
        busy: &Numbers,
        number: &OpaqueId,
        link: Option<CancellationToken>,
    ) -> Result<Self, Running> {
        let mut running = lock(busy);
        if let Some(other) = running.get(number) {
            return Err(other.clone());
        }
        let ended = CancellationToken::new();
        running.insert(number.clone(), Running { link, ended });
        Ok(Self {
            busy: Arc::clone(busy),
            number: number.clone(),
        })
    }
}

impl Drop for OneCommand {
    fn drop(&mut self) {
        if let Some(running) = lock(&self.busy).remove(&self.number) {
            running.ended.cancel();
        }
    }
}

fn lock(busy: &Numbers) -> MutexGuard<'_, HashMap<OpaqueId, Running>> {
    busy.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Turns a panic of the backend into a failure, so the command still gets its result.
async fn caught<T>(
    command: impl Future<Output = Result<T, BackendError>>,
) -> Result<T, BackendError> {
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

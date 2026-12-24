use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use seira_wa::backend::{Backend, BackendError, Code, Events};
use seira_wa::command::{
    Download, HistoryRequest, MessageId, OpaqueId, Revoke, Send as SendMessage, Typing, TypingState,
};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Call {
    ServeOnly {
        numbers: Vec<String>,
    },
    LinkQr {
        number: String,
    },
    LinkCode {
        number: String,
        phone: String,
    },
    Logout {
        number: String,
    },
    Send {
        chat: String,
        text: String,
    },
    Revoke {
        chat: String,
        message: String,
    },
    Typing {
        chat: String,
        composing: bool,
    },
    HistoryRequest {
        chat: String,
        before: String,
        count: u8,
    },
    Download {
        reference: String,
        path: String,
    },
}

/// What happens after the fake has issued a code.
#[derive(Clone, Copy)]
pub enum Then {
    Expires,
    LinkedAfter(Duration),
    Panics,
}

/// A scripted WhatsApp client. It has no network and no storage.
pub struct FakeBackend {
    codes: Vec<(&'static str, Duration, Then)>,
    logout: (Duration, Result<(), BackendError>),
    chat: (Duration, Result<(), BackendError>),
    events: Mutex<Option<Arc<dyn Events>>>,
    calls: Mutex<Vec<Call>>,
    cancelled: AtomicUsize,
}

impl FakeBackend {
    pub fn linking(codes: &[(&'static str, Duration, Then)]) -> Self {
        Self {
            codes: codes.to_vec(),
            logout: (Duration::ZERO, Ok(())),
            chat: (Duration::ZERO, Ok(())),
            events: Mutex::default(),
            calls: Mutex::default(),
            cancelled: AtomicUsize::default(),
        }
    }

    pub fn logging_out(takes: Duration, result: Result<(), BackendError>) -> Self {
        Self {
            logout: (takes, result),
            ..Self::linking(&[])
        }
    }

    /// Answers every command for a chat with `result`.
    pub fn chatting(takes: Duration, result: Result<(), BackendError>) -> Self {
        Self {
            chat: (takes, result),
            ..Self::linking(&[])
        }
    }

    /// Where the engine wants events, from its start until its stop.
    pub fn events(&self) -> Option<Arc<dyn Events>> {
        self.events.lock().unwrap().clone()
    }

    pub fn calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().clone()
    }

    /// How many calls saw their cancellation and returned.
    pub fn cancelled(&self) -> usize {
        self.cancelled.load(Ordering::Relaxed)
    }

    async fn wait(&self, cancel: &CancellationToken, time: Duration) -> Result<(), BackendError> {
        let ended = cancel
            .run_until_cancelled(tokio::time::sleep(time))
            .await
            .ok_or(BackendError::Cancelled);
        if ended.is_err() {
            self.cancelled.fetch_add(1, Ordering::Relaxed);
        }
        ended
    }

    async fn chat(&self, cancel: CancellationToken, call: Call) -> Result<(), BackendError> {
        self.record(call);
        let (takes, result) = self.chat;
        self.wait(&cancel, takes).await?;
        result
    }

    fn record(&self, call: Call) {
        self.calls.lock().unwrap().push(call);
    }

    async fn link(
        &self,
        cancel: CancellationToken,
        make: fn(&'static str, Duration) -> Result<Code, BackendError>,
        mut on_code: impl FnMut(Code) + Send,
    ) -> Result<(), BackendError> {
        for &(value, lifetime, then) in &self.codes {
            on_code(make(value, lifetime)?);
            let linked_after = match then {
                Then::LinkedAfter(delay) if delay < lifetime => Some(delay),
                Then::Panics => panic!("the fake client broke"),
                _ => None,
            };
            self.wait(&cancel, linked_after.unwrap_or(lifetime)).await?;
            if linked_after.is_some() {
                return Ok(());
            }
        }
        Err(BackendError::CodeExpired)
    }
}

impl Backend for FakeBackend {
    async fn start(&self, events: Arc<dyn Events>) {
        *self.events.lock().unwrap() = Some(events);
    }

    async fn serve_only(&self, numbers: Vec<OpaqueId>) {
        self.record(Call::ServeOnly {
            numbers: numbers
                .iter()
                .map(|number| number.as_str().into())
                .collect(),
        });
    }

    async fn stop(&self) {
        *self.events.lock().unwrap() = None;
    }

    async fn link_qr(
        &self,
        cancel: CancellationToken,
        number: &str,
        on_code: impl FnMut(Code) + Send,
    ) -> Result<(), BackendError> {
        self.record(Call::LinkQr {
            number: number.into(),
        });
        let make = |value, lifetime| Ok(Code::qr(value, lifetime)?);
        self.link(cancel, make, on_code).await
    }

    async fn link_code(
        &self,
        cancel: CancellationToken,
        number: &str,
        phone: &str,
        on_code: impl FnMut(Code) + Send,
    ) -> Result<(), BackendError> {
        self.record(Call::LinkCode {
            number: number.into(),
            phone: phone.into(),
        });
        let make = |value, lifetime| Ok(Code::pairing(value, lifetime)?);
        self.link(cancel, make, on_code).await
    }

    async fn logout(&self, cancel: CancellationToken, number: &str) -> Result<(), BackendError> {
        self.record(Call::Logout {
            number: number.into(),
        });
        let (takes, result) = self.logout;
        self.wait(&cancel, takes).await?;
        result
    }

    async fn send(
        &self,
        cancel: CancellationToken,
        message: &SendMessage,
    ) -> Result<MessageId, BackendError> {
        let text = message.text.as_ref().map_or("", |text| text.as_str());
        let call = Call::Send {
            chat: message.chat.as_str().into(),
            text: text.into(),
        };
        self.chat(cancel, call).await?;
        MessageId::try_from("SENT1".to_owned()).map_err(|_| BackendError::Failed)
    }

    async fn revoke(
        &self,
        cancel: CancellationToken,
        message: &Revoke,
    ) -> Result<(), BackendError> {
        let call = Call::Revoke {
            chat: message.chat.as_str().into(),
            message: message.message.as_str().into(),
        };
        self.chat(cancel, call).await
    }

    async fn typing(&self, cancel: CancellationToken, typing: &Typing) -> Result<(), BackendError> {
        let call = Call::Typing {
            chat: typing.chat.as_str().into(),
            composing: typing.state == TypingState::Composing,
        };
        self.chat(cancel, call).await
    }

    async fn history_request(
        &self,
        cancel: CancellationToken,
        request: &HistoryRequest,
    ) -> Result<(), BackendError> {
        let call = Call::HistoryRequest {
            chat: request.chat.as_str().into(),
            before: request.before.as_str().into(),
            count: request.count.get(),
        };
        self.chat(cancel, call).await
    }

    async fn download(
        &self,
        cancel: CancellationToken,
        download: &Download,
    ) -> Result<(), BackendError> {
        let call = Call::Download {
            reference: download.reference.as_str().into(),
            path: download.path.as_str().into(),
        };
        self.chat(cancel, call).await
    }
}

use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use seira_wa::backend::{Backend, BackendError, Code};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Call {
    LinkQr { number: String },
    LinkCode { number: String, phone: String },
    Logout { number: String },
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
    calls: Mutex<Vec<Call>>,
    cancelled: AtomicUsize,
}

impl FakeBackend {
    pub fn linking(codes: &[(&'static str, Duration, Then)]) -> Self {
        Self {
            codes: codes.to_vec(),
            logout: (Duration::ZERO, Ok(())),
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
}

//! The events of the command loop, as `shared/whatsapp-wire.ts` defines them.

use serde::Serialize;

use crate::backend::BackendError;

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event<'a> {
    Result {
        id: &'a str,
        number: &'a str,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<ResultError>,
    },
    /// `code` is pairing material: never log it.
    Qr {
        id: &'a str,
        number: &'a str,
        code: &'a str,
        expires_in: u16,
    },
    /// `code` is pairing material: never log it.
    PairCode {
        id: &'a str,
        number: &'a str,
        code: &'a str,
        expires_in: u16,
    },
    Status {
        number: &'a str,
        state: State,
    },
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ResultError {
    NotLinked,
    NotFound,
    Invalid,
    Rejected,
    RateLimited,
    Failed,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Pairing,
    Connected,
}

impl From<BackendError> for ResultError {
    fn from(error: BackendError) -> Self {
        match error {
            BackendError::NotLinked => Self::NotLinked,
            BackendError::NotFound => Self::NotFound,
            BackendError::Invalid => Self::Invalid,
            BackendError::Rejected => Self::Rejected,
            BackendError::RateLimited => Self::RateLimited,
            BackendError::CodeExpired
            | BackendError::Cancelled
            | BackendError::Unavailable
            | BackendError::Failed => Self::Failed,
        }
    }
}

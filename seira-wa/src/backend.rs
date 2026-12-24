//! The contract between Seira's helper process and a WhatsApp client.

use std::error::Error;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use tokio_util::sync::CancellationToken;

use crate::ack::Unconfirmed;
use crate::command::{
    Download, HistoryRequest, MessageId, OpaqueId, Revoke, Send as SendMessage, Typing,
};
use crate::event::Event;

/// Where a backend reports what happens on its numbers.
pub trait Events: Send + Sync {
    /// Sends an event that needs no answer.
    fn emit(&self, event: &Event<'_>);

    /// Sends an event that carries `eid` and waits until the server has stored it.
    ///
    /// `Ok` is the only result that permits a confirmation to WhatsApp.
    fn deliver<'a>(
        &'a self,
        number: &'a str,
        eid: &'a str,
        event: &'a Event<'a>,
    ) -> Pin<Box<dyn Future<Output = Result<(), Unconfirmed>> + Send + 'a>>;
}

/// A WhatsApp client that holds every linked number.
///
/// `number` is the opaque identifier that the server gave a linked account, never a phone number.
///
/// A call that sees `cancel` stops its work, releases what it holds and returns
/// [`BackendError::Cancelled`]. A cancelled link leaves the number unlinked.
pub trait Backend: Send + Sync {
    /// Lets [`Backend::serve_only`] connect numbers until [`Backend::stop`]. How each connection goes, and what
    /// arrives on it, goes to `events`.
    fn start(&self, events: Arc<dyn Events>) -> impl Future<Output = ()> + Send;

    /// Keeps these numbers connected, each one as soon as it is linked, and disconnects every other one. The keys of
    /// the others stay. Each call replaces the one before it, and nothing is connected before the first one.
    ///
    /// It returns at once.
    fn serve_only(&self, numbers: Vec<OpaqueId>) -> impl Future<Output = ()> + Send;

    /// Ends the connections of [`Backend::start`] and lets go of its `events`. The numbers stay linked.
    fn stop(&self) -> impl Future<Output = ()> + Send;

    /// Links a number with a QR code.
    ///
    /// Calls `on_code` at once for each code that WhatsApp issues; a new code replaces the one
    /// before it. Returns when the number is linked or the attempt ends. Returns
    /// [`BackendError::CodeExpired`] when the last code expires and WhatsApp issues no other.
    fn link_qr(
        &self,
        cancel: CancellationToken,
        number: &str,
        on_code: impl FnMut(Code) + Send,
    ) -> impl Future<Output = Result<(), BackendError>> + Send;

    /// Links a number with a code that the person types on the phone.
    ///
    /// `phone` is the phone number in digits. It is personal data: do not log it. Codes, expiry
    /// and the return value work as in [`Backend::link_qr`].
    fn link_code(
        &self,
        cancel: CancellationToken,
        number: &str,
        phone: &str,
        on_code: impl FnMut(Code) + Send,
    ) -> impl Future<Output = Result<(), BackendError>> + Send;

    /// Signs the number out of WhatsApp and deletes its keys.
    ///
    /// After a cancelled logout the keys are either all there or all deleted, and the caller can
    /// call it again.
    fn logout(
        &self,
        cancel: CancellationToken,
        number: &str,
    ) -> impl Future<Output = Result<(), BackendError>> + Send;

    /// Sends one message to one chat and returns its id.
    ///
    /// After an error the message may still have left. The caller must not send it again by itself.
    fn send(
        &self,
        cancel: CancellationToken,
        message: &SendMessage,
    ) -> impl Future<Output = Result<MessageId, BackendError>> + Send;

    /// Deletes one message of the number for everyone.
    fn revoke(
        &self,
        cancel: CancellationToken,
        message: &Revoke,
    ) -> impl Future<Output = Result<(), BackendError>> + Send;

    /// Shows or clears the typing indicator in one chat.
    fn typing(
        &self,
        cancel: CancellationToken,
        typing: &Typing,
    ) -> impl Future<Output = Result<(), BackendError>> + Send;

    /// Asks the phone for older messages. They arrive later as `history` events with the id of the request.
    fn history_request(
        &self,
        cancel: CancellationToken,
        request: &HistoryRequest,
    ) -> impl Future<Output = Result<(), BackendError>> + Send;

    /// Downloads the file of a message into the file that the server made for it.
    ///
    /// Returns [`BackendError::NotFound`] when WhatsApp no longer has the file.
    fn download(
        &self,
        cancel: CancellationToken,
        download: &Download,
    ) -> impl Future<Output = Result<(), BackendError>> + Send;
}

/// Why a backend call failed. It carries no detail, so no private text can leave with it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum BackendError {
    NotLinked,
    NotFound,
    Invalid,
    Rejected,
    RateLimited,
    TooLarge,
    CodeExpired,
    Cancelled,
    /// This build or process has no WhatsApp client.
    Unavailable,
    Failed,
}

impl fmt::Display for BackendError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::NotLinked => "number is not linked",
            Self::NotFound => "not found",
            Self::Invalid => "invalid request",
            Self::Rejected => "rejected",
            Self::RateLimited => "rate limited",
            Self::TooLarge => "too large",
            Self::CodeExpired => "linking code expired",
            Self::Cancelled => "cancelled",
            Self::Unavailable => "WhatsApp client is not available",
            Self::Failed => "failed",
        })
    }
}

impl Error for BackendError {}

impl From<InvalidCode> for BackendError {
    fn from(_: InvalidCode) -> Self {
        Self::Failed
    }
}

/// A QR code or a phone pairing code that the wire contract allows.
///
/// The value links a device to the account, so `Debug` hides it.
#[derive(Clone, PartialEq, Eq)]
pub struct Code {
    value: String,
    expires_in_secs: u16,
}

impl Code {
    const MAX_QR_UTF16_UNITS: usize = 512;

    /// Makes a QR code: 1 to 512 UTF-16 units, with 1 to 600 seconds to live.
    pub fn qr(value: impl Into<String>, expires_in: Duration) -> Result<Self, InvalidCode> {
        Self::checked(value.into(), expires_in, |value| {
            (1..=Self::MAX_QR_UTF16_UNITS).contains(&value.encode_utf16().count())
        })
    }

    /// Makes a phone pairing code: 4 to 16 of `A-Z`, `0-9` and `-`, with 1 to 600 seconds to live.
    pub fn pairing(value: impl Into<String>, expires_in: Duration) -> Result<Self, InvalidCode> {
        Self::checked(value.into(), expires_in, |value| {
            (4..=16).contains(&value.len())
                && value
                    .bytes()
                    .all(|byte| matches!(byte, b'A'..=b'Z' | b'0'..=b'9' | b'-'))
        })
    }

    fn checked(
        value: String,
        expires_in: Duration,
        fits: impl FnOnce(&str) -> bool,
    ) -> Result<Self, InvalidCode> {
        match u16::try_from(expires_in.as_secs()) {
            Ok(expires_in_secs @ 1..=600) if fits(&value) => Ok(Self {
                value,
                expires_in_secs,
            }),
            _ => Err(InvalidCode),
        }
    }

    pub fn value(&self) -> &str {
        &self.value
    }

    /// Whole seconds that the code lives, counted from the moment the backend hands it over.
    pub fn expires_in_secs(&self) -> u16 {
        self.expires_in_secs
    }
}

impl fmt::Debug for Code {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Code")
            .field("expires_in_secs", &self.expires_in_secs)
            .finish_non_exhaustive()
    }
}

/// A code that the wire contract does not allow.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvalidCode;

impl fmt::Display for InvalidCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("the wire contract does not allow this code")
    }
}

impl Error for InvalidCode {}

#[cfg(test)]
mod tests {
    use super::*;

    const TTL: Duration = Duration::from_secs(20);

    #[test]
    fn qr_code_keeps_the_wire_limits() {
        assert!(Code::qr("", TTL).is_err());
        assert!(Code::qr("a".repeat(512), TTL).is_ok());
        assert!(Code::qr("a".repeat(513), TTL).is_err());
        assert!(Code::qr("\u{1F600}".repeat(256), TTL).is_ok());
        assert!(Code::qr("\u{1F600}".repeat(257), TTL).is_err());
    }

    #[test]
    fn pairing_code_keeps_the_wire_limits() {
        for good in ["ABCD-EFGH", "1234", "ABCDEFGH12345678"] {
            assert!(Code::pairing(good, TTL).is_ok(), "{good}");
        }
        for bad in [
            "",
            "ABC",
            "ABCDEFGH123456789",
            "abcd-efgh",
            "ABCD EFGH",
            "ABCD\n",
        ] {
            assert!(Code::pairing(bad, TTL).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn lifetime_is_1_to_600_whole_seconds() {
        for (lifetime, want) in [
            (Duration::ZERO, None),
            (Duration::from_millis(999), None),
            (Duration::from_millis(1_999), Some(1)),
            (Duration::from_secs(600), Some(600)),
            (Duration::from_secs(601), None),
            (Duration::from_secs(65_537), None),
        ] {
            let got = Code::qr("2@code", lifetime).map(|code| code.expires_in_secs());
            assert_eq!(got.ok(), want, "{lifetime:?}");
        }
    }

    #[test]
    fn debug_hides_the_code() {
        let code = Code::pairing("ABCD-EFGH", TTL).unwrap();
        assert!(!format!("{code:?}").contains("ABCD"));
    }

    #[test]
    fn an_invalid_code_fails_the_call() {
        assert_eq!(BackendError::from(InvalidCode), BackendError::Failed);
    }
}

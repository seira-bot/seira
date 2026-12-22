use tokio_util::sync::CancellationToken;

use crate::backend::{Backend, BackendError, Code};

/// The backend of a build without a WhatsApp client: every call fails with
/// [`BackendError::Unavailable`].
#[derive(Clone, Copy, Debug, Default)]
pub struct UnavailableBackend;

impl Backend for UnavailableBackend {
    async fn link_qr(
        &self,
        _cancel: CancellationToken,
        _number: &str,
        _on_code: impl FnMut(Code) + Send,
    ) -> Result<(), BackendError> {
        Err(BackendError::Unavailable)
    }

    async fn link_code(
        &self,
        _cancel: CancellationToken,
        _number: &str,
        _phone: &str,
        _on_code: impl FnMut(Code) + Send,
    ) -> Result<(), BackendError> {
        Err(BackendError::Unavailable)
    }

    async fn logout(&self, _cancel: CancellationToken, _number: &str) -> Result<(), BackendError> {
        Err(BackendError::Unavailable)
    }
}

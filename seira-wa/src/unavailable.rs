use std::sync::Arc;

use tokio_util::sync::CancellationToken;

use crate::backend::{Backend, BackendError, Code, Events};
use crate::command::{
    Download, HistoryRequest, MessageId, OpaqueId, Revoke, Send as SendMessage, Typing,
};

/// The backend of a build without a WhatsApp client: every call fails with
/// [`BackendError::Unavailable`].
#[derive(Clone, Copy, Debug, Default)]
pub struct UnavailableBackend;

impl Backend for UnavailableBackend {
    async fn start(&self, _events: Arc<dyn Events>) {}

    async fn serve_only(&self, _numbers: Vec<OpaqueId>) {}

    async fn stop(&self) {}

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

    async fn send(
        &self,
        _cancel: CancellationToken,
        _message: &SendMessage,
    ) -> Result<MessageId, BackendError> {
        Err(BackendError::Unavailable)
    }

    async fn revoke(
        &self,
        _cancel: CancellationToken,
        _message: &Revoke,
    ) -> Result<(), BackendError> {
        Err(BackendError::Unavailable)
    }

    async fn typing(
        &self,
        _cancel: CancellationToken,
        _typing: &Typing,
    ) -> Result<(), BackendError> {
        Err(BackendError::Unavailable)
    }

    async fn history_request(
        &self,
        _cancel: CancellationToken,
        _request: &HistoryRequest,
    ) -> Result<(), BackendError> {
        Err(BackendError::Unavailable)
    }

    async fn download(
        &self,
        _cancel: CancellationToken,
        _download: &Download,
    ) -> Result<(), BackendError> {
        Err(BackendError::Unavailable)
    }
}

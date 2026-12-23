//! The [`Backend`] on the pinned WhatsApp client.
//!
//! A number is connected only while it is linked or signed out. Nothing stores messages yet, so the
//! client leaves each one with WhatsApp: it does not decrypt it and does not confirm it.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::mpsc;
use tokio::time::{Instant, timeout, timeout_at};
use tokio_util::sync::CancellationToken;
use whatsapp_rust::bot::{Bot, BotHandle};
use whatsapp_rust::client::interceptor::{Interception, InterceptorHandle};
use whatsapp_rust::http::HttpClient;
use whatsapp_rust::pair_code::PairCodeOptions;
use whatsapp_rust::store::SqliteStore;
use whatsapp_rust::transport::TransportFactory;
use whatsapp_rust::types::events::{Event, EventHandler, EventInterest, EventKind};
use whatsapp_rust::wacore::store::DevicePropsOverride;
use whatsapp_rust::wacore::store::error::StoreError;
use whatsapp_rust::{
    ClientOptions, DeregistrationOutcome, OwnedNodeRef, PresencePolicy, TokioRuntime,
};

use crate::backend::{Backend, BackendError, Code};
use crate::session::Sessions;

/// How long WhatsApp may stay silent when the next step is not the person's.
const PATIENCE: Duration = Duration::from_secs(90);
/// How long a client that stopped may hold on to its store. A task that starts at sign-in holds it for
/// 10 seconds.
const RELEASE: Duration = Duration::from_secs(20);

/// The events that link a number or end its session. No other event leaves the client.
const KINDS: &[EventKind] = &[
    EventKind::PairingQrCode,
    EventKind::PairingQrCodesExhausted,
    EventKind::PairingCode,
    EventKind::PairingCodeRefresh,
    EventKind::PairingCodeError,
    EventKind::PairSuccess,
    EventKind::PairError,
    EventKind::OfflineSyncCompleted,
    EventKind::Connected,
    EventKind::LoggedOut,
    EventKind::TemporaryBan,
    EventKind::ClientOutdated,
];

/// How the client reaches WhatsApp.
pub struct Network {
    pub transport: Arc<dyn TransportFactory>,
    pub http: Arc<dyn HttpClient>,
    pub options: ClientOptions,
}

/// Links numbers and keeps their keys. The caller runs one call at a time for each number.
pub struct ClientBackend {
    sessions: Sessions,
    network: Network,
}

impl ClientBackend {
    /// Opens the session store in `folder`.
    pub async fn open(folder: &Path, network: Network) -> Result<Self, BackendError> {
        Ok(Self {
            sessions: Sessions::open(folder).await?,
            network,
        })
    }

    async fn link(
        &self,
        cancel: CancellationToken,
        number: &str,
        phone: Option<&str>,
        on_code: impl FnMut(Code) + Send,
    ) -> Result<(), BackendError> {
        if self.sessions.find(number).await?.is_some() {
            return Err(BackendError::Rejected);
        }
        let device = self.sessions.create().await?;
        let linked = self.link_device(cancel, &device, phone, on_code).await;
        let kept = match linked {
            Ok(()) => self
                .sessions
                .keep(number, &device)
                .await
                .map_err(Into::into),
            Err(error) => Err(error),
        };
        if kept.is_err() {
            self.sessions.remove(device.device_id()).await?;
        }
        kept
    }

    async fn link_device(
        &self,
        cancel: CancellationToken,
        device: &SqliteStore,
        phone: Option<&str>,
        on_code: impl FnMut(Code) + Send,
    ) -> Result<(), BackendError> {
        let mut session = Session::start(&self.network, device, phone).await?;
        let paired = pair(&mut session.events, phone.is_some(), on_code);
        let paired = cancel
            .run_until_cancelled(paired)
            .await
            .unwrap_or(Err(BackendError::Cancelled));
        if paired.is_err() {
            // The phone may already show the device, so this also signs it out.
            session.sign_out().await;
            return paired;
        }
        session.close().await
    }
}

impl Backend for ClientBackend {
    async fn link_qr(
        &self,
        cancel: CancellationToken,
        number: &str,
        on_code: impl FnMut(Code) + Send,
    ) -> Result<(), BackendError> {
        self.link(cancel, number, None, on_code).await
    }

    async fn link_code(
        &self,
        cancel: CancellationToken,
        number: &str,
        phone: &str,
        on_code: impl FnMut(Code) + Send,
    ) -> Result<(), BackendError> {
        self.link(cancel, number, Some(phone), on_code).await
    }

    async fn logout(&self, cancel: CancellationToken, number: &str) -> Result<(), BackendError> {
        let device = self.sessions.find(number).await?;
        let device = device.ok_or(BackendError::NotLinked)?;
        let mut session = Session::start(&self.network, &device, None).await?;
        let connected = cancel
            .run_until_cancelled(sign_in(&mut session.events))
            .await
            .unwrap_or(Err(BackendError::Cancelled));
        // The keys are of no use once WhatsApp has removed the device. Until then they stay, so the
        // person can try again.
        let removed = session.sign_out().await || connected == Ok(SignIn::DeviceGone);
        if !removed {
            return Err(connected.err().unwrap_or(BackendError::Failed));
        }
        Ok(self.sessions.remove(device.device_id()).await?)
    }
}

impl From<StoreError> for BackendError {
    fn from(_: StoreError) -> Self {
        Self::Failed
    }
}

/// Follows a link attempt until WhatsApp has accepted the new device and signed it in.
async fn pair(
    events: &mut Events,
    by_phone: bool,
    mut on_code: impl FnMut(Code),
) -> Result<(), BackendError> {
    let mut deadline = Instant::now() + PATIENCE;
    let mut at_deadline = BackendError::Failed;
    loop {
        let event = next(events, deadline).await.unwrap_or(Err(at_deadline))?;
        let (code, lifetime) = match &*event {
            // The client also makes QR codes while it waits for a phone code. It can repeat one just
            // before its end, when there is no whole second left to show it.
            Event::PairingQrCode(qr) if !by_phone && qr.timeout >= Duration::from_secs(1) => {
                (Code::qr(&qr.code, qr.timeout)?, qr.timeout)
            }
            Event::PairingCode(pairing) if by_phone => (
                Code::pairing(&pairing.code, pairing.timeout)?,
                pairing.timeout,
            ),
            Event::PairingQrCodesExhausted(_) if !by_phone => {
                return Err(BackendError::CodeExpired);
            }
            Event::PairingCodeRefresh(_) => return Err(BackendError::CodeExpired),
            Event::PairingCodeError(error) => {
                return Err(match error.rejection {
                    Some(rejection) if rejection.is_throttled() => BackendError::RateLimited,
                    Some(_) => BackendError::Rejected,
                    None => BackendError::Failed,
                });
            }
            Event::PairSuccess(_) => {
                deadline = Instant::now() + PATIENCE;
                at_deadline = BackendError::Failed;
                continue;
            }
            // Only a linked device signs in. When WhatsApp ends the first connection at once, the
            // client gives no `PairSuccess`.
            Event::OfflineSyncCompleted(_) | Event::Connected(_) => return Ok(()),
            Event::PairError(_) | Event::LoggedOut(_) | Event::TemporaryBan(_) => {
                return Err(BackendError::Rejected);
            }
            Event::ClientOutdated(_) => return Err(BackendError::Failed),
            _ => continue,
        };
        deadline = Instant::now() + lifetime + PATIENCE;
        at_deadline = BackendError::CodeExpired;
        on_code(code);
    }
}

#[derive(PartialEq)]
enum SignIn {
    Done,
    /// The person removed the device on the phone.
    DeviceGone,
}

async fn sign_in(events: &mut Events) -> Result<SignIn, BackendError> {
    let deadline = Instant::now() + PATIENCE;
    loop {
        let event = next(events, deadline)
            .await
            .unwrap_or(Err(BackendError::Failed))?;
        match &*event {
            Event::OfflineSyncCompleted(_) | Event::Connected(_) => return Ok(SignIn::Done),
            Event::LoggedOut(_) => return Ok(SignIn::DeviceGone),
            Event::TemporaryBan(_) => return Err(BackendError::Rejected),
            Event::ClientOutdated(_) => return Err(BackendError::Failed),
            _ => {}
        }
    }
}

type Events = mpsc::UnboundedReceiver<Arc<Event>>;

/// `None` at the deadline, and a failure when the client is gone.
async fn next(events: &mut Events, deadline: Instant) -> Option<Result<Arc<Event>, BackendError>> {
    let event = timeout_at(deadline, events.recv()).await.ok()?;
    Some(event.ok_or(BackendError::Failed))
}

struct Forward(mpsc::UnboundedSender<Arc<Event>>);

impl EventHandler for Forward {
    fn handle_event(&self, event: Arc<Event>) {
        let _ = self.0.send(event);
    }

    fn interest(&self) -> EventInterest {
        EventInterest::of(KINDS)
    }
}

/// One running client. It connects at once.
struct Session {
    bot: BotHandle,
    events: Events,
    _messages: InterceptorHandle,
}

impl Session {
    async fn start(
        network: &Network,
        device: &SqliteStore,
        phone: Option<&str>,
    ) -> Result<Self, BackendError> {
        let (sender, events) = mpsc::unbounded_channel();
        let mut options = network.options.clone();
        // A device that shows as online stops the notifications on the phone.
        options.presence_policy = PresencePolicy::Manual;
        let mut builder = Bot::builder()
            .with_backend(device.clone())
            .with_transport_factory_arc(Arc::clone(&network.transport))
            .with_http_client_arc(Arc::clone(&network.http))
            .with_runtime(TokioRuntime)
            .with_client_options(options)
            // The name in the list of linked devices on the phone.
            .with_device_props(DevicePropsOverride::new().with_os("Seira"))
            .with_event_handler(Forward(sender));
        if let Some(phone) = phone {
            builder = builder.with_pair_code(PairCodeOptions {
                phone_number: phone.to_owned(),
                ..Default::default()
            });
        }
        let bot = builder.build().await.map_err(|_| BackendError::Failed)?;
        let messages = bot
            .client()
            .add_stanza_interceptor(Arc::new(leave_messages));
        Ok(Self {
            bot: bot.spawn(),
            events,
            _messages: messages,
        })
    }

    /// Stops the client. Fails if the keys did not reach the store.
    async fn close(self) -> Result<(), BackendError> {
        let released = self.bot.client().store_release();
        let report = self.bot.shutdown().await;
        let _ = timeout(RELEASE, released.wait()).await;
        report.shutdown.device.map_err(|_| BackendError::Failed)
    }

    /// Asks WhatsApp to remove the device, then stops the client. `true` if WhatsApp removed it.
    async fn sign_out(self) -> bool {
        let released = self.bot.client().store_release();
        let report = self.bot.client().logout().await;
        self.bot.await;
        let _ = timeout(RELEASE, released.wait()).await;
        matches!(report.deregistration, DeregistrationOutcome::Confirmed)
    }
}

/// WhatsApp keeps a message that gets no answer and sends it again.
fn leave_messages(stanza: &OwnedNodeRef) -> Interception {
    if stanza.tag() == "message" {
        Interception::Handled
    } else {
        Interception::Pass
    }
}

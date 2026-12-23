//! The [`Backend`] on the pinned WhatsApp client.
//!
//! A number is connected only during a link or a logout. Nothing stores messages yet, so the client
//! does not decrypt or keep one, and it leaves each chat message with WhatsApp. The library still
//! acknowledges a newsletter message and a status, and an interceptor cannot stop that.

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
use whatsapp_rust::types::events::{
    ConnectFailureReason, Event, EventHandler, EventInterest, EventKind, LoggedOut,
};
use whatsapp_rust::wacore::store::DevicePropsOverride;
use whatsapp_rust::wacore::store::error::StoreError;
use whatsapp_rust::{
    ClientOptions, DeregistrationOutcome, OwnedNodeRef, PresencePolicy, TokioRuntime,
};

use crate::backend::{Backend, BackendError, Code};
use crate::session::Sessions;

/// How long WhatsApp may stay silent during a link when the next step is not the person's.
const PATIENCE: Duration = Duration::from_secs(90);
/// The limit of a link, without the end of the client. New codes could extend it without an end. The
/// server waits 420 seconds.
const LINK: Duration = Duration::from_secs(370);
/// How long a phone code still counts after its end. The person can confirm it at the last moment, and
/// the answer of WhatsApp then comes later.
const LAST_MOMENT: Duration = Duration::from_secs(5);
/// The limits of a logout. The server waits 30 seconds for the result.
const SIGN_IN: Duration = Duration::from_secs(12);
const SIGN_OUT: Duration = Duration::from_secs(8);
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
        let mut session = match Session::start(&self.network, &device, phone).await {
            Ok(session) => session,
            Err(error) => {
                self.sessions.remove(device.device_id()).await?;
                return Err(error);
            }
        };
        let paired = pair(&mut session.events, phone.is_some(), on_code);
        let paired = timeout(LINK, cancel.run_until_cancelled(paired))
            .await
            .unwrap_or(Some(Err(BackendError::Failed)))
            .unwrap_or(Err(BackendError::Cancelled));
        let linked = match paired {
            Ok(()) => self.keep(number, &device, &session).await,
            Err(error) => Err(error),
        };
        if linked.is_ok() {
            session.close().await;
        } else {
            // The phone may already show the device, so this also signs it out.
            let end = session.sign_out().await;
            self.delete(&device, end.released).await?;
        }
        linked
    }

    /// Completes a link while the client still runs, so that a failure can sign the device out and
    /// the end of this process cannot lose the keys of a device that the phone shows.
    async fn keep(
        &self,
        number: &str,
        device: &SqliteStore,
        session: &Session,
    ) -> Result<(), BackendError> {
        let keys = session.bot.client().persistence_manager();
        keys.flush().await.map_err(|_| BackendError::Failed)?;
        Ok(self.sessions.keep(number, device).await?)
    }

    /// Deletes a device. A client that still holds the store could write parts of it again, so then
    /// only the number goes, and the next start of the process deletes the keys.
    async fn delete(&self, device: &SqliteStore, released: bool) -> Result<(), BackendError> {
        self.sessions.forget(device.device_id()).await?;
        if released {
            self.sessions.remove(device.device_id()).await?;
        }
        Ok(())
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
        let end = session.sign_out().await;
        if !end.confirmed && connected != Ok(SignIn::DeviceGone) {
            return Err(connected.err().unwrap_or(BackendError::Failed));
        }
        self.delete(&device, end.released).await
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
        // The next QR code comes by itself, but a phone gets only this code.
        let patience = if by_phone { LAST_MOMENT } else { PATIENCE };
        deadline = Instant::now() + lifetime + patience;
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
    let deadline = Instant::now() + SIGN_IN;
    loop {
        let event = next(events, deadline)
            .await
            .unwrap_or(Err(BackendError::Failed))?;
        match &*event {
            Event::OfflineSyncCompleted(_) | Event::Connected(_) => return Ok(SignIn::Done),
            Event::LoggedOut(end) if device_gone(end) => return Ok(SignIn::DeviceGone),
            Event::LoggedOut(_) => return Err(BackendError::Rejected),
            Event::TemporaryBan(_) => return Err(BackendError::Rejected),
            Event::ClientOutdated(_) => return Err(BackendError::Failed),
            _ => {}
        }
    }
}

/// The client also reports a locked account and an unknown refusal as a logout. Those say nothing
/// about the device.
pub(crate) fn device_gone(end: &LoggedOut) -> bool {
    if end.on_connect {
        return end.reason == ConnectFailureReason::LoggedOut;
    }
    let Some(stanza) = &end.raw else {
        return false;
    };
    match stanza.get_optional_child("conflict") {
        Some(conflict) => conflict
            .attrs()
            .optional_string("type")
            .is_some_and(|kind| kind == "device_removed"),
        None => stanza
            .attrs()
            .optional_string("code")
            .is_some_and(|code| code == "401" || code == "516"),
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

    /// Stops the client and waits until another one can use the device.
    async fn close(self) {
        let released = self.bot.client().store_release();
        // The keys are in the store since `keep`.
        let _ = self.bot.shutdown().await;
        let _ = timeout(RELEASE, released.wait()).await;
    }

    /// Asks WhatsApp to remove the device, then stops the client.
    async fn sign_out(self) -> SignOut {
        let released = self.bot.client().store_release();
        let report = timeout(SIGN_OUT, self.bot.client().logout()).await;
        let confirmed = report
            .is_ok_and(|report| matches!(report.deregistration, DeregistrationOutcome::Confirmed));
        let _ = self.bot.shutdown().await;
        SignOut {
            confirmed,
            released: timeout(RELEASE, released.wait()).await.is_ok(),
        }
    }
}

struct SignOut {
    /// WhatsApp removed the device.
    confirmed: bool,
    /// The client no longer holds the store.
    released: bool,
}

/// WhatsApp keeps a chat message that gets no answer and sends it again.
fn leave_messages(stanza: &OwnedNodeRef) -> Interception {
    if matches!(stanza.tag(), "message" | "status") {
        Interception::Handled
    } else {
        Interception::Pass
    }
}

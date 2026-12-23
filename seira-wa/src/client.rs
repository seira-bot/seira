//! The [`Backend`] on the pinned WhatsApp client.
//!
//! Between [`Backend::start`] and [`Backend::stop`] every linked number stays connected, and the server gets
//! what arrives. The client of a link does not decrypt or keep a message: it leaves each one with WhatsApp
//! for the client that follows.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, PoisonError};
use std::time::Duration;

use tokio::sync::{Mutex, Semaphore, mpsc};
use tokio::task::JoinSet;
use tokio::time::{Instant, timeout, timeout_at};
use tokio_util::sync::CancellationToken;
use whatsapp_rust::bot::{Bot, BotHandle};
use whatsapp_rust::client::interceptor::{Interception, InterceptorHandle};
use whatsapp_rust::features::ChatActivity;
use whatsapp_rust::http::HttpClient;
use whatsapp_rust::pair_code::PairCodeOptions;
use whatsapp_rust::send::{RevokeType, SendOptions, SendRequest};
use whatsapp_rust::transport::TransportFactory;
use whatsapp_rust::types::events::{
    ConnectFailureReason, Event, EventHandler, EventInterest, EventKind, LoggedOut,
};
use whatsapp_rust::wacore::store::DevicePropsOverride;
use whatsapp_rust::wacore::store::error::StoreError;
use whatsapp_rust::wacore_binary::JidExt as _;
use whatsapp_rust::{
    Client, ClientOptions, DeregistrationOutcome, OwnedNodeRef, PresencePolicy, TokioRuntime,
};

use crate::backend::{Backend, BackendError, Code, Events as ServerEvents};
use crate::command::{
    Download, HistoryRequest, MessageId, Revoke, Send as SendMessage, Typing, TypingState,
};
use crate::device::DeviceData;
use crate::feed::{Feed, Hooks};
use crate::live::{Current, Live};
use crate::media;
use crate::outgoing;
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
/// How long a download may take, with the wait for the connection. The server waits 120 seconds.
const DOWNLOAD: Duration = Duration::from_secs(100);
/// How long a client that stopped may hold on to its store. A task that starts at sign-in holds it for
/// 10 seconds.
const RELEASE: Duration = Duration::from_secs(20);
/// How long the clients may take to stop with the process. The server ends the process after 5 seconds.
const STOP: Duration = Duration::from_secs(4);

/// The events that link a number or end its session. No other event leaves the client of a link.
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

/// What a number that stays connected gives besides [`KINDS`].
const LIVE_KINDS: &[EventKind] = &[
    EventKind::Disconnected,
    EventKind::StreamReplaced,
    EventKind::Messages,
    EventKind::UndecryptableMessage,
    EventKind::Receipt,
    EventKind::IncomingCall,
    EventKind::MissedCall,
    EventKind::GroupUpdate,
];

/// How the client reaches WhatsApp.
pub struct Network {
    pub transport: Arc<dyn TransportFactory>,
    pub http: Arc<dyn HttpClient>,
    pub options: ClientOptions,
}

/// Links numbers, keeps their keys and keeps them connected. The caller runs one link or logout at a time
/// for each number.
pub struct ClientBackend {
    sessions: Arc<Sessions>,
    network: Arc<Network>,
    /// The numbers that were linked when the store was opened. [`Backend::start`] takes them.
    linked: std::sync::Mutex<Vec<(String, DeviceData)>>,
    live: Mutex<Connected>,
    uploads: Semaphore,
}

#[derive(Default)]
struct Connected {
    /// Present between `start` and `stop`.
    events: Option<Arc<dyn ServerEvents>>,
    numbers: HashMap<String, Live>,
}

impl ClientBackend {
    /// Opens the session store in `folder`.
    pub async fn open(folder: &Path, network: Network) -> Result<Self, BackendError> {
        let sessions = Sessions::open(folder).await?;
        Ok(Self {
            linked: sessions.linked().await?.into(),
            sessions: Arc::new(sessions),
            network: Arc::new(network),
            live: Mutex::default(),
            uploads: Semaphore::new(outgoing::MAX_UPLOADS),
        })
    }

    /// Keeps a linked number connected from now on, if the backend runs.
    async fn connect(&self, number: &str, device: DeviceData) {
        let mut live = self.live.lock().await;
        let Some(events) = &live.events else {
            return;
        };
        let feed = Feed::new(
            number.to_owned(),
            device.device_id(),
            Arc::clone(&self.sessions),
            Arc::clone(events),
        );
        let kept = Live::start(Arc::clone(&self.network), device, Arc::new(feed));
        live.numbers.insert(number.to_owned(), kept);
    }

    /// The client of a number, when it is signed in.
    async fn client(&self, number: &str) -> Result<(Arc<Client>, Arc<Feed>), BackendError> {
        let (mut current, feed) = {
            let live = self.live.lock().await;
            let kept = live.numbers.get(number).ok_or(BackendError::NotLinked)?;
            (kept.client(), Arc::clone(&kept.feed))
        };
        let ready = async {
            let started = |current: &Current| !matches!(current, Current::Starting);
            let current = current.wait_for(started).await.ok()?.clone();
            let Current::Open(client) = current else {
                return None;
            };
            client.wait_for_session_ready(SIGN_IN).await.ok()?;
            Some(client)
        };
        if let Ok(Some(client)) = timeout(SIGN_IN, ready).await {
            return Ok((client, feed));
        }
        // The person can remove the device on the phone at any time.
        let linked = self.sessions.find(number).await?.is_some();
        Err(if linked {
            BackendError::Failed
        } else {
            BackendError::NotLinked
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
        let mut session = match Session::start(&self.network, &device, phone, None).await {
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
            self.connect(number, device).await;
        } else {
            // The phone may already show the device, so this also signs it out.
            let end = session.sign_out().await;
            delete(&self.sessions, &device, end.released).await?;
        }
        linked
    }

    /// Completes a link while the client still runs, so that a failure can sign the device out and
    /// the end of this process cannot lose the keys of a device that the phone shows.
    async fn keep(
        &self,
        number: &str,
        device: &DeviceData,
        session: &Session,
    ) -> Result<(), BackendError> {
        let keys = session.bot.client().persistence_manager();
        keys.flush().await.map_err(|_| BackendError::Failed)?;
        Ok(self.sessions.keep(number, device).await?)
    }
}

/// Deletes a device. A client that still holds the store could write parts of it again, so then only the
/// number goes, and the next start of the process deletes the keys.
pub(crate) async fn delete(
    sessions: &Sessions,
    device: &DeviceData,
    released: bool,
) -> Result<(), BackendError> {
    sessions.forget(device.device_id()).await?;
    if released {
        sessions.remove(device.device_id()).await?;
    }
    Ok(())
}

async fn unless<T>(
    cancel: CancellationToken,
    work: impl Future<Output = Result<T, BackendError>>,
) -> Result<T, BackendError> {
    let done = cancel.run_until_cancelled(work).await;
    done.unwrap_or(Err(BackendError::Cancelled))
}

impl Backend for ClientBackend {
    async fn start(&self, events: Arc<dyn ServerEvents>) {
        self.live.lock().await.events = Some(events);
        let linked = {
            let mut linked = self.linked.lock().unwrap_or_else(PoisonError::into_inner);
            std::mem::take(&mut *linked)
        };
        for (number, device) in linked {
            self.connect(&number, device).await;
        }
    }

    async fn stop(&self) {
        let Connected { numbers, .. } = std::mem::take(&mut *self.live.lock().await);
        let mut ends = JoinSet::new();
        for kept in numbers.into_values() {
            ends.spawn(async move {
                if let Some(session) = kept.end().await {
                    let _ = session.bot.shutdown().await;
                }
            });
        }
        let _ = timeout(STOP, async { while ends.join_next().await.is_some() {} }).await;
    }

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
        let kept = self.live.lock().await.numbers.remove(number);
        let open = match kept {
            Some(kept) => kept.end().await,
            None => None,
        };
        // The person can have removed the device on the phone in the meantime. Then its keys are gone too.
        let device = match self.sessions.find(number).await {
            Ok(Some(device)) => device,
            Ok(None) => return Ok(()),
            Err(error) => {
                if let Some(session) = open {
                    session.close().await;
                }
                self.connect(number, device).await;
                return Err(error.into());
            }
        };
        let mut session = match open {
            Some(session) => {
                if !session.client().is_logged_in() {
                    // It may wait before its next try.
                    session.client().reconnect_immediately().await;
                }
                session
            }
            None => match Session::start(&self.network, &device, None, None).await {
                Ok(session) => session,
                Err(error) => {
                    self.connect(number, device).await;
                    return Err(error);
                }
            },
        };
        let connected = if session.client().is_logged_in() {
            Ok(SignIn::Done)
        } else {
            unless(cancel, sign_in(&mut session.events)).await
        };
        // The keys are of no use once WhatsApp has removed the device. Until then they stay, so the
        // person can try again.
        let end = session.sign_out().await;
        if !end.confirmed && connected != Ok(SignIn::DeviceGone) {
            self.connect(number, device).await;
            return Err(connected.err().unwrap_or(BackendError::Failed));
        }
        delete(&self.sessions, &device, end.released).await
    }

    async fn send(
        &self,
        cancel: CancellationToken,
        message: &SendMessage,
    ) -> Result<MessageId, BackendError> {
        let chat = outgoing::chat(&message.chat)?;
        unless(cancel, async {
            let (client, _) = self.client(message.number.as_str()).await?;
            let content = outgoing::content(&client, message, &self.uploads).await?;
            let mut options = SendOptions::default();
            if let Some(id) = &message.message {
                let id = id.as_str().try_into().map_err(|_| BackendError::Invalid)?;
                options = options.with_message_id(id);
            }
            let request = SendRequest::new(&chat, content).with_options(options);
            let sent = client.send(request).await?;
            MessageId::try_from(sent.message_id.to_string()).map_err(|_| BackendError::Failed)
        })
        .await
    }

    async fn revoke(
        &self,
        cancel: CancellationToken,
        message: &Revoke,
    ) -> Result<(), BackendError> {
        let chat = outgoing::chat(&message.chat)?;
        unless(cancel, async {
            let (client, _) = self.client(message.number.as_str()).await?;
            let id = message.message.as_str();
            if chat.is_newsletter() {
                let revoked = client.newsletter().revoke_message_raw(&chat, id).await;
                return revoked.map_err(|_| BackendError::Failed);
            }
            client
                .revoke_message_raw(chat, id, RevokeType::Sender)
                .await?;
            Ok(())
        })
        .await
    }

    async fn typing(&self, cancel: CancellationToken, typing: &Typing) -> Result<(), BackendError> {
        let chat = outgoing::chat(&typing.chat)?;
        let state = match typing.state {
            TypingState::Composing => ChatActivity::Typing,
            TypingState::Paused => ChatActivity::Idle,
        };
        unless(cancel, async {
            let (client, _) = self.client(typing.number.as_str()).await?;
            let sent = client.chatstate().send(&chat, state).await;
            sent.map_err(|_| BackendError::Failed)
        })
        .await
    }

    async fn history_request(
        &self,
        cancel: CancellationToken,
        request: &HistoryRequest,
    ) -> Result<(), BackendError> {
        let chat = outgoing::chat(&request.chat)?;
        if chat.is_newsletter() {
            // The phone does not keep the posts of a channel for another device.
            return Err(BackendError::Invalid);
        }
        unless(cancel, async {
            let (client, feed) = self.client(request.number.as_str()).await?;
            let id = client.generate_message_id();
            feed.expect_history(id.to_string(), request.id.clone());
            let asked = client
                .fetch_message_history_with_id(
                    &chat,
                    request.before.as_str(),
                    request.before_from_me,
                    request.before_at.as_millis(),
                    request.count.get().into(),
                    &id,
                )
                .await;
            asked.map_err(|_| {
                feed.forget_history(id.as_str());
                BackendError::Failed
            })
        })
        .await
    }

    async fn download(
        &self,
        cancel: CancellationToken,
        download: &Download,
    ) -> Result<(), BackendError> {
        let number = download.number.as_str();
        let references = self.sessions.references(number);
        // The key of the handle is gone when `content.key` was lost.
        let file = references.open(download.reference.as_str());
        let file = file.ok_or(BackendError::NotFound)?;
        unless(cancel, async {
            let saved = timeout(DOWNLOAD, async {
                let (client, _) = self.client(number).await?;
                media::save(&client, &file, download.path.as_str().into()).await
            });
            saved.await.unwrap_or(Err(BackendError::Failed))
        })
        .await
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

struct Forward {
    events: mpsc::UnboundedSender<Arc<Event>>,
    /// Present on the client of a number that stays connected.
    feed: Option<Arc<Feed>>,
}

impl EventHandler for Forward {
    fn handle_event(&self, event: Arc<Event>) {
        // The server has these already, and nobody reads them here. In the queue their content would stay in
        // memory while the server is slow.
        if matches!(&*event, Event::Messages(batch) if batch.hook_committed) {
            return;
        }
        if self.feed.as_ref().is_some_and(|feed| feed.keep(&event)) {
            return;
        }
        let _ = self.events.send(event);
    }

    fn interest(&self) -> EventInterest {
        if self.feed.is_some() {
            EventInterest::of(&[KINDS, LIVE_KINDS].concat())
        } else {
            EventInterest::of(KINDS)
        }
    }
}

/// One running client. It connects at once.
pub(crate) struct Session {
    pub bot: BotHandle,
    pub events: Events,
    /// Present on the client of a link or a logout.
    _messages: Option<InterceptorHandle>,
}

impl Session {
    /// With a `feed`, the client takes messages and gives them to the server. Without one it leaves them with
    /// WhatsApp.
    pub async fn start(
        network: &Network,
        device: &DeviceData,
        phone: Option<&str>,
        feed: Option<&Arc<Feed>>,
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
            .with_event_handler(Forward {
                events: sender,
                feed: feed.cloned(),
            });
        if let Some(feed) = feed {
            builder = builder
                .with_inbound_durability_hook(Hooks(Arc::clone(feed)))
                .with_history_sync_durability_hook(Hooks(Arc::clone(feed)));
        }
        if let Some(phone) = phone {
            builder = builder.with_pair_code(PairCodeOptions {
                phone_number: phone.to_owned(),
                ..Default::default()
            });
        }
        let bot = builder.build().await.map_err(|_| BackendError::Failed)?;
        let messages = match feed {
            Some(feed) => {
                feed.serve(&bot.client());
                None
            }
            None => Some(
                bot.client()
                    .add_stanza_interceptor(Arc::new(leave_messages)),
            ),
        };
        Ok(Self {
            bot: bot.spawn(),
            events,
            _messages: messages,
        })
    }

    pub fn client(&self) -> Arc<Client> {
        self.bot.client()
    }

    /// Stops the client and waits until another one can use the device. Returns false when the client still
    /// holds the store.
    pub async fn close(self) -> bool {
        let released = self.bot.client().store_release();
        // The keys are in the store since `keep`.
        let _ = self.bot.shutdown().await;
        timeout(RELEASE, released.wait()).await.is_ok()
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

#[cfg(test)]
mod tests {
    use whatsapp_rust::types::events::{BatchOrigin, InboundMessage, MessageBatch};
    use whatsapp_rust::types::message::MessageInfo;
    use whatsapp_rust::waproto::whatsapp::Message;

    use super::*;

    #[tokio::test]
    async fn a_message_that_the_server_has_does_not_wait_in_the_queue() {
        let (sender, mut events) = mpsc::unbounded_channel();
        let forward = Forward {
            events: sender,
            feed: None,
        };
        for committed in [true, false] {
            let message = InboundMessage::builder()
                .message(Arc::new(Message::default()))
                .info(Arc::new(MessageInfo::default()))
                .build();
            let batch = MessageBatch::builder()
                .messages(Arc::from([message]))
                .origin(BatchOrigin::Live)
                .hook_committed(committed)
                .build();
            forward.handle_event(Arc::new(Event::Messages(batch)));
            assert_eq!(events.try_recv().is_err(), committed);
        }
    }
}

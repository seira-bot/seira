//! What arrives for one number, on its way to the server.
//!
//! The client confirms a message to WhatsApp only after a hook here returns `Ok`, and a hook returns `Ok`
//! only after the server stored the message.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::Duration;

use tokio::select;
use tokio::sync::{Notify, mpsc};
use tokio::task::JoinHandle;
use tokio::time::{Instant, sleep_until};
use whatsapp_rust::bytes::Bytes;
use whatsapp_rust::types::events::{Event as ClientEvent, InboundMessage, LazyHistorySync};
use whatsapp_rust::types::message::MessageInfo;
use whatsapp_rust::wacore::history_sync::MAX_DECOMPRESSED;
use whatsapp_rust::wacore::store::error::StoreError;
use whatsapp_rust::waproto::whatsapp::message::HistorySyncType;
use whatsapp_rust::{
    Client, HistorySyncDurabilityHook, HistorySyncKey, HistorySyncMetadata, HookResult,
    InboundDurabilityHook, Jid as ClientJid, Server, async_trait,
};

use crate::ack::Unconfirmed;
use crate::backend::Events;
use crate::command::{Jid, OpaqueId};
use crate::device::DeviceData;
use crate::event::{Event, Message, Newsletter, PollVote, Source, State};
use crate::kept::{self, Kept};
use crate::live::now;
use crate::normalize::{self, Account, Arrived, Expected, History, SealedVote};
use crate::session::Sessions;

/// The client writes the secret of a poll a moment after the poll arrived. A batch waits for that once, not
/// for each vote, because every chat of the number waits with it.
const SECRET_WAIT: Duration = Duration::from_secs(1);

/// How long the phone and the sender have to send a message that the client could not read, before the chat
/// shows a notice in its place. The client reports neither its last request to the sender nor a phone that
/// does not answer. The message still replaces the notice when it comes later.
const MESSAGE_WAIT: Duration = Duration::from_secs(2 * 60);

pub struct Feed {
    pub number: String,
    pub device_id: i32,
    pub sessions: Arc<Sessions>,
    events: Arc<dyn Events>,
    client: OnceLock<Mutex<Weak<Client>>>,
    /// The `history_request` commands that the phone has not answered, by the id that the client gave them.
    requests: Mutex<HashMap<String, OpaqueId>>,
    /// Something is still with WhatsApp because the server did not store it.
    pub unconfirmed: Notify,
    /// [`Feed::deliver_kept`] has something to do.
    kept: Notify,
    /// The server gets every kept message again, not only the new ones.
    again: AtomicBool,
    /// What found no place in the store and none in the queue of its session.
    late: Mutex<Vec<Arc<ClientEvent>>>,
    /// The server hears nothing more from this process.
    ended: AtomicBool,
}

impl Feed {
    pub fn new(
        number: String,
        device_id: i32,
        sessions: Arc<Sessions>,
        events: Arc<dyn Events>,
    ) -> Self {
        Self {
            number,
            device_id,
            sessions,
            events,
            client: OnceLock::new(),
            requests: Mutex::default(),
            unconfirmed: Notify::new(),
            kept: Notify::new(),
            again: AtomicBool::new(false),
            late: Mutex::default(),
            ended: AtomicBool::new(false),
        }
    }

    /// Sets the client that the hooks work for. It holds the hooks, so they must not keep it alive.
    pub fn serve(&self, client: &Arc<Client>) {
        let slot = self.client.get_or_init(Mutex::default);
        *lock(slot) = Arc::downgrade(client);
    }

    /// The account that `client` serves, once it is linked.
    pub fn account(&self, client: &Client) -> Option<Account> {
        let references = self.sessions.references(&self.number);
        Some(Account {
            phone: client.pn()?,
            lid: client.lid(),
            refer: Arc::new(move |file| references.of(file)),
        })
    }

    /// Tells the server the addresses of the number, so it finds a mention of the number in a group.
    pub fn introduce(&self, client: &Client) {
        if let Some(account) = self.account(client) {
            self.introduce_as(&account);
        }
    }

    /// Does the same from the store, before a client runs. The server takes no event of a number before it knows whose
    /// phone it is, and a client can have messages before it reports that it is connected.
    pub async fn introduce_stored(&self, device: &DeviceData) {
        let Some((phone, lid)) = device.addresses().await else {
            return;
        };
        self.introduce_as(&Account {
            phone,
            lid,
            refer: Arc::new(|_| None),
        });
    }

    fn introduce_as(&self, account: &Account) {
        self.emit(&Event::Account {
            number: &self.number,
            addresses: &account.own_addresses(),
        });
    }

    pub fn emit(&self, event: &Event<'_>) {
        self.events.emit(event);
    }

    pub fn status(&self, state: State) {
        self.emit(&Event::Status {
            number: &self.number,
            state,
            until: None,
        });
    }

    /// Remembers which command asked for a part of the history. It must happen before the phone is asked.
    pub fn expect_history(&self, request: String, command: OpaqueId) {
        lock(&self.requests).insert(request, command);
    }

    pub fn forget_history(&self, request: &str) {
        lock(&self.requests).remove(request);
    }

    /// Writes down what the client confirms to WhatsApp without the hook. The client confirms it after this
    /// returns, so no end of the process can lose it. Returns false for every other event, and when the
    /// store fails.
    pub fn keep(&self, event: &ClientEvent) -> bool {
        if let ClientEvent::UndecryptableMessage(notice) = event
            && normalize::expected(notice, now()) == Some(Expected::Message)
        {
            let info = &notice.info;
            let awaited = kept::notice_of(info).is_some_and(|notice| {
                let sender = &info.source.sender;
                self.sessions
                    .await_message(self.device_id, sender, &info.id, &notice)
                    .is_ok()
            });
            self.kept.notify_one();
            return awaited;
        }
        let Some(messages) = kept::unrepeated(event, now()) else {
            return false;
        };
        let keep = |message: &Vec<u8>| self.sessions.keep_message(self.device_id, message);
        let all = messages.iter().all(|message| keep(message).is_ok());
        self.kept.notify_one();
        all
    }

    /// Holds an event that the queue of its session has no place for, when the client confirms it although the
    /// session ends. A session that ends gives only the few events that the client works on.
    pub fn hold(&self, event: Arc<ClientEvent>) {
        if matches!(
            &*event,
            ClientEvent::UndecryptableMessage(_) | ClientEvent::Messages(_)
        ) {
            lock(&self.late).push(event);
        }
    }

    /// Writes down what [`Feed::hold`] has, when the store works again.
    pub fn keep_late(&self) {
        let mut works = true;
        // Each try can wait for the store, so the first one that fails is the last one.
        lock(&self.late).retain(|event| {
            works = works && self.keep(event);
            !works
        });
    }

    /// Gives the server what the store still did not take.
    pub async fn report_late(&self, client: &Client) {
        let late = std::mem::take(&mut *lock(&self.late));
        for event in late {
            self.report(client, &event).await;
        }
    }

    /// Makes [`Feed::deliver_kept`] start again with the oldest message.
    pub fn deliver_again(&self) {
        self.again.store(true, Ordering::Relaxed);
        self.kept.notify_one();
    }

    /// Gives the server each kept message once, in their order, and all of them once more after each
    /// [`Feed::deliver_again`]. A notice comes after [`MESSAGE_WAIT`], unless its message came.
    pub async fn deliver_kept(&self, client: &Client) {
        let mut last = 0;
        let mut waits = HashMap::new();
        loop {
            let end = waits.values().min().copied();
            select! {
                () = self.kept.notified() => {}
                () = sleep_until(end.unwrap_or_else(Instant::now)), if end.is_some() => {}
            }
            self.end_waits(&mut waits).await;
            if self.again.swap(false, Ordering::Relaxed) {
                last = 0;
            }
            let secrets = Instant::now() + SECRET_WAIT;
            let places = self.sessions.kept_messages(self.device_id, last).await;
            if places.is_err() {
                self.unconfirmed.notify_one();
            }
            for place in places.unwrap_or_default() {
                // The messages that follow keep their tries when the process ends.
                if self.has_ended() {
                    return;
                }
                last = place;
                if self.store_kept(client, place, secrets).await.is_err() {
                    self.unconfirmed.notify_one();
                }
            }
        }
    }

    /// Keeps the notices whose time is over. `waits` has the end of each other one by its place. It starts
    /// again with the process, so the clock of the computer has no part in it.
    async fn end_waits(&self, waits: &mut HashMap<i64, Instant>) {
        let next = Instant::now() + MESSAGE_WAIT;
        let Ok(places) = self.sessions.awaited(self.device_id, None).await else {
            waits.values_mut().for_each(|end| *end = next);
            return;
        };
        let current: HashSet<_> = places.iter().collect();
        waits.retain(|place, _| current.contains(place));
        for place in places {
            let end = waits.entry(place).or_insert(next);
            if *end > Instant::now() {
                continue;
            }
            let ended = self.sessions.stop_awaiting(self.device_id, place).await;
            if ended.is_ok() {
                waits.remove(&place);
            } else {
                *end = next;
            }
        }
    }

    async fn store_kept(&self, client: &Client, place: i64, secrets: Instant) -> HookResult {
        let account = self.account(client).ok_or(Unconfirmed::Stopped)?;
        let Some(attempt) = self.sessions.begin_message(self.device_id, place).await? else {
            return Ok(());
        };
        let stored = match attempt.kept {
            Kept::Message(arrived) => {
                self.end_wait(&arrived.info).await;
                let stored = self.store(client, &arrived, &account, secrets).await;
                match normalize::message(&arrived, &account) {
                    // The server may take the notice of a message that it can never store.
                    Some(Arrived::Message(Message { change: None, .. }))
                        if stored.is_err() && attempt.overdue && !self.has_ended() =>
                    {
                        self.notice(client, &arrived.info).await
                    }
                    _ => stored,
                }
            }
            Kept::Notice(info) => self.notice(client, &info).await,
        };
        match stored {
            Ok(()) => Ok(self.sessions.release_message(self.device_id, place).await?),
            // It goes to the server again after each connection, but it causes none.
            Err(_) if attempt.overdue => Ok(()),
            failed => failed,
        }
    }

    async fn notice(&self, client: &Client, info: &MessageInfo) -> HookResult {
        if let Some(message) = normalize::unreadable(info) {
            self.message(client, message).await?;
        }
        Ok(())
    }

    /// Gives the server what the client reports without waiting for an answer. WhatsApp has already the
    /// confirmation of each of these, so one that the server does not store is lost. A channel post is
    /// read again after the next connection.
    pub async fn report(&self, client: &Client, event: &ClientEvent) {
        let Some(account) = self.account(client) else {
            return;
        };
        match event {
            ClientEvent::Messages(batch) => {
                // These come without the hook: channel posts, and what [`Feed::keep`] could not write down.
                let secrets = Instant::now() + SECRET_WAIT;
                for arrived in batch.iter() {
                    if self.store(client, arrived, &account, secrets).await.is_ok() {
                        self.end_wait(&arrived.info).await;
                    }
                }
            }
            ClientEvent::UndecryptableMessage(notice) => {
                // The store failed, so a notice that would wait can only come now.
                if normalize::expected(notice, now()).is_some() {
                    let _ = self.notice(client, &notice.info).await;
                }
            }
            ClientEvent::Receipt(receipt) => {
                for receipt in &normalize::receipts(receipt) {
                    self.emit(&Event::Receipt {
                        number: &self.number,
                        receipt,
                    });
                }
            }
            ClientEvent::IncomingCall(call) => self.call(normalize::incoming_call(call)).await,
            ClientEvent::MissedCall(call) => self.call(normalize::missed_call(call)).await,
            _ => {}
        }
    }

    async fn call(&self, call: Option<crate::event::Call>) {
        if let Some(call) = &call {
            let eid = &next_eid();
            let number = &self.number;
            let _ = self.deliver(eid, &Event::Call { number, eid, call }).await;
        }
    }

    pub async fn newsletter(&self, newsletter: &Newsletter) -> Result<(), Unconfirmed> {
        let eid = &next_eid();
        let event = Event::Newsletter {
            number: &self.number,
            eid,
            newsletter,
        };
        self.deliver(eid, &event).await
    }

    /// Deletes the notice of a message that is safe now. The server drops one that comes all the same.
    async fn end_wait(&self, info: &MessageInfo) {
        let source = &info.source;
        let other = source.sender_alt.as_ref().unwrap_or(&source.sender);
        let senders = [&source.sender, other];
        let _ = self
            .sessions
            .arrived(self.device_id, senders, &info.id)
            .await;
    }

    /// The secrets of the polls that came before `arrived` are written at the time `secrets`.
    async fn store(
        &self,
        client: &Client,
        arrived: &InboundMessage,
        account: &Account,
        secrets: Instant,
    ) -> HookResult {
        match normalize::message(arrived, account) {
            Some(Arrived::Message(message)) => self.message(client, message).await?,
            Some(Arrived::Post(post)) => self.newsletter(&post).await?,
            Some(Arrived::Reaction(mut reaction)) => {
                if reaction.sender_alt.is_none() {
                    reaction.sender_alt = other_address(client, &reaction.sender).await;
                }
                let eid = &next_eid();
                let event = Event::Reaction {
                    number: &self.number,
                    eid,
                    reaction: &reaction,
                };
                self.deliver(eid, &event).await?;
            }
            Some(Arrived::Vote(sealed)) => {
                let chat = &arrived.info.source.chat;
                // Without the secret of its poll nobody can ever read the vote.
                let Some(mut vote) = self.open_vote(client, chat, &sealed, secrets).await? else {
                    return Ok(());
                };
                if vote.voter_alt.is_none() {
                    vote.voter_alt = other_address(client, &vote.voter).await;
                }
                let eid = &next_eid();
                let event = Event::PollVote {
                    number: &self.number,
                    eid,
                    vote: &vote,
                };
                self.deliver(eid, &event).await?;
            }
            None => {}
        }
        Ok(())
    }

    /// `None` when the client does not know the poll, or its secret does not open the vote.
    async fn open_vote(
        &self,
        client: &Client,
        chat: &ClientJid,
        sealed: &SealedVote,
        secrets: Instant,
    ) -> Result<Option<PollVote>, StoreError> {
        let mut creators = Vec::new();
        for creator in sealed.creators() {
            let alias = alias(client, creator).await;
            creators.push((creator, alias));
        }
        self.find_vote(chat, sealed, &creators, secrets).await
    }

    /// `creators` has each address of the creator of the poll, with one more that the client knows.
    async fn find_vote(
        &self,
        chat: &ClientJid,
        sealed: &SealedVote,
        creators: &[(&ClientJid, Option<ClientJid>)],
        secrets: Instant,
    ) -> Result<Option<PollVote>, StoreError> {
        let poll = sealed.poll().as_str();
        for time in [Instant::now(), secrets] {
            sleep_until(time).await;
            for (creator, alias) in creators {
                for address in std::iter::once(*creator).chain(alias) {
                    let secret = self
                        .sessions
                        .poll_secret(self.device_id, chat, address, poll);
                    let secret = secret.await?;
                    let vote = secret.and_then(|secret| sealed.open(&secret, alias.as_ref()));
                    if vote.is_some() {
                        return Ok(vote);
                    }
                }
            }
        }
        Ok(None)
    }

    async fn message(&self, client: &Client, mut message: Message) -> Result<(), Unconfirmed> {
        if message.sender_alt.is_none() {
            message.sender_alt = other_address(client, &message.sender).await;
        }
        if message.from_me && message.chat_alt.is_none() {
            message.chat_alt = other_person(client, &message.chat).await;
        }
        let eid = &next_eid();
        let event = Event::Msg {
            number: &self.number,
            eid,
            source: Source::Live,
            message: &message,
        };
        self.deliver(eid, &event).await
    }

    async fn deliver(&self, eid: &str, event: &Event<'_>) -> Result<(), Unconfirmed> {
        let delivered = self.events.deliver(&self.number, eid, event).await;
        if delivered == Err(Unconfirmed::Stopped) {
            self.ended.store(true, Ordering::Relaxed);
        }
        delivered
    }

    pub fn has_ended(&self) -> bool {
        self.ended.load(Ordering::Relaxed)
    }

    fn current(&self) -> Option<Arc<Client>> {
        lock(self.client.get()?).upgrade()
    }

    async fn store_messages(&self, client: &Client, batch: &[InboundMessage]) -> HookResult {
        let account = self.account(client).ok_or(Unconfirmed::Stopped)?;
        let secrets = Instant::now() + SECRET_WAIT;
        for arrived in batch {
            self.store(client, arrived, &account, secrets).await?;
            self.end_wait(&arrived.info).await;
            for id in normalize::not_found(arrived) {
                for place in self.sessions.awaited(self.device_id, Some(&id)).await? {
                    // A notice that cannot be kept now comes when its time is over.
                    let _ = self.sessions.stop_awaiting(self.device_id, place).await;
                }
                self.kept.notify_one();
            }
        }
        Ok(())
    }

    async fn store_history(
        &self,
        client: &Client,
        metadata: &HistorySyncMetadata<'_>,
        compressed: &[u8],
    ) -> HookResult {
        let account = self.account(client).ok_or(Unconfirmed::Stopped)?;
        let request = metadata.peer_data_request_session_id;
        let part = LazyHistorySync::new(
            Bytes::copy_from_slice(compressed),
            MAX_DECOMPRESSED as usize,
            metadata.sync_type.unwrap_or(-1),
            metadata.chunk_order,
            metadata.progress,
        );
        let mut batches = Reader::start(move |batches| {
            for batch in History::new(&part, &account).into_iter().flatten() {
                if batches.blocking_send(batch).is_err() {
                    break;
                }
            }
        });
        let command = request.and_then(|request| lock(&self.requests).get(request).cloned());
        let on_demand = metadata.sync_type == Some(HistorySyncType::ON_DEMAND as i32);
        let mut others = HashMap::new();
        while let Some(batch) = batches.next().await? {
            let mut batch = batch?;
            for message in &mut batch.messages {
                if message.from_me {
                    if !others.contains_key(&message.chat) {
                        let other = other_person(client, &message.chat).await;
                        others.insert(message.chat.clone(), other);
                    }
                    message.chat_alt = others[&message.chat].clone();
                }
                if message.sender_alt.is_some() {
                    continue;
                }
                if !others.contains_key(&message.sender) {
                    let other = other_address(client, &message.sender).await;
                    others.insert(message.sender.clone(), other);
                }
                message.sender_alt = others[&message.sender].clone();
            }
            let eid = &next_eid();
            let event = Event::History {
                number: &self.number,
                eid,
                // This process may not know the request any more. The server must not take the answer
                // for the import after linking.
                id: command
                    .as_ref()
                    .map(OpaqueId::as_str)
                    .or(on_demand.then_some(eid.as_str())),
                batch: &batch,
            };
            self.deliver(eid, &event).await?;
        }
        if let Some(request) = request {
            self.forget_history(request);
        }
        Ok(())
    }
}

/// Real work that gives its results one by one, on a thread of its own. It waits while a result is stored.
struct Reader<T> {
    results: mpsc::Receiver<T>,
    thread: JoinHandle<()>,
}

impl<T: Send + 'static> Reader<T> {
    fn start(read: impl FnOnce(mpsc::Sender<T>) + Send + 'static) -> Self {
        let (sender, results) = mpsc::channel(1);
        Self {
            results,
            thread: tokio::task::spawn_blocking(move || read(sender)),
        }
    }

    /// `None` only when the work ended normally. Do not call it again after that.
    async fn next(&mut self) -> Result<Option<T>, Unconfirmed> {
        if let Some(result) = self.results.recv().await {
            return Ok(Some(result));
        }
        // The error of the thread can hold text of a message, so it goes no further.
        let ended = (&mut self.thread).await;
        ended.map(|()| None).map_err(|_| Unconfirmed::Stopped)
    }
}

/// The hooks of the client, which owns them.
pub struct Hooks(pub Arc<Feed>);

#[async_trait]
impl InboundDurabilityHook for Hooks {
    async fn on_messages(&self, client: Arc<Client>, batch: &[InboundMessage]) -> HookResult {
        let stored = self.0.store_messages(&client, batch).await;
        if stored.is_err() {
            self.0.unconfirmed.notify_one();
        }
        stored
    }
}

/// The client asks for a part of the history once. So its offer stays in the session store until the
/// server has the messages.
#[async_trait]
impl HistorySyncDurabilityHook for Hooks {
    async fn on_notification(
        &self,
        key: &HistorySyncKey,
        _metadata: &HistorySyncMetadata<'_>,
        notification: &[u8],
    ) -> HookResult {
        let Self(feed) = self;
        let sessions = &feed.sessions;
        Ok(sessions.retain(feed.device_id, key, notification).await?)
    }

    async fn on_compressed_chunk(
        &self,
        key: &HistorySyncKey,
        metadata: &HistorySyncMetadata<'_>,
        compressed: &[u8],
    ) -> HookResult {
        let Self(feed) = self;
        let client = feed.current().ok_or(Unconfirmed::Stopped)?;
        let stored = feed.store_history(&client, metadata, compressed).await;
        // No later try can read a damaged part.
        let damaged = matches!(&stored, Err(error) if error.is::<normalize::Unreadable>());
        if stored.is_ok() || damaged {
            feed.sessions.release(feed.device_id, key).await?;
        } else {
            feed.unconfirmed.notify_one();
        }
        stored
    }
}

/// The LID of a phone-number address, or the reverse, when the client has learned it.
async fn other_address(client: &Client, person: &Jid) -> Option<Jid> {
    let other = alias(client, &person.as_str().parse().ok()?).await?;
    Jid::try_from(other.to_string()).ok()
}

/// Like [`other_address`], for a chat. A group or a channel has none.
async fn other_person(client: &Client, chat: &Jid) -> Option<Jid> {
    let server = chat.as_str().rsplit('@').next();
    if !matches!(server, Some("lid" | "s.whatsapp.net")) {
        return None;
    }
    other_address(client, chat).await
}

async fn alias(client: &Client, person: &ClientJid) -> Option<ClientJid> {
    let known = client.get_lid_pn_entry(person).await.ok()??;
    Some(if person.is_lid() {
        ClientJid::new(&*known.phone_number, Server::Pn)
    } else {
        ClientJid::new(&*known.lid, Server::Lid)
    })
}

/// The server refuses an id that it has not answered yet, so each delivery gets a new one.
fn next_eid() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    format!("e{}", NEXT.fetch_add(1, Ordering::Relaxed))
}

fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
#[allow(clippy::field_reassign_with_default)]
mod tests {
    use std::pin::Pin;

    use tokio::time::sleep;
    use whatsapp_rust::types::message::{MessageInfo, MessageSource};
    use whatsapp_rust::wacore::poll::{compute_option_hash, encrypt_poll_vote_with_secret};
    use whatsapp_rust::wacore::store::traits::MsgSecretStore as _;
    use whatsapp_rust::waproto::whatsapp as wa;

    use super::*;

    const ANN: &str = "10000000002@s.whatsapp.net";
    const SECRET: [u8; 32] = [7; 32];

    struct NoServer;

    impl Events for NoServer {
        fn emit(&self, _: &Event<'_>) {}

        fn deliver<'a>(
            &'a self,
            _: &'a str,
            _: &'a str,
            _: &'a Event<'a>,
        ) -> Pin<Box<dyn Future<Output = Result<(), Unconfirmed>> + Send + 'a>> {
            Box::pin(async { Ok(()) })
        }
    }

    /// A vote of Ann in her own poll.
    fn sealed_vote() -> SealedVote {
        let choice = [compute_option_hash("Rice").to_vec()];
        let (payload, iv) =
            encrypt_poll_vote_with_secret(&choice, &SECRET, "P1", ANN, ANN).unwrap();
        let mut key = wa::MessageKey::default();
        key.id = Some("P1".into());
        key.from_me = Some(true);
        let mut vote = wa::message::PollEncValue::default();
        vote.enc_payload = Some(payload);
        vote.enc_iv = Some(iv.to_vec());
        let mut update = wa::message::PollUpdateMessage::default();
        update.poll_creation_message_key = Some(key).into();
        update.vote = Some(vote).into();
        let mut message = wa::Message::default();
        message.poll_update_message = Some(update).into();

        let ann: ClientJid = ANN.parse().unwrap();
        let mut info = MessageInfo::default();
        info.id = "V1".into();
        info.source = MessageSource {
            chat: ann.clone(),
            sender: ann,
            ..Default::default()
        };
        let arrived = InboundMessage::builder()
            .message(Arc::new(message))
            .info(Arc::new(info))
            .build();
        let account = Account {
            phone: "10000000000@s.whatsapp.net".parse().unwrap(),
            lid: None,
            refer: Arc::new(|_| None),
        };
        match normalize::message(&arrived, &account) {
            Some(Arrived::Vote(vote)) => vote,
            _ => panic!("not a vote"),
        }
    }

    /// Time passes only while nothing reads or writes the store.
    #[tokio::test(start_paused = true)]
    async fn a_poll_secret_that_the_client_writes_late_opens_the_vote() {
        let folder = tempfile::tempdir().unwrap();
        let sessions = Arc::new(Sessions::open(folder.path()).await.unwrap());
        let device = sessions.create().await.unwrap();
        let feed = Feed::new(
            "n1".into(),
            device.device_id(),
            Arc::clone(&sessions),
            Arc::new(NoServer),
        );
        let (ann, sealed) = (ANN.parse().unwrap(), sealed_vote());
        let creators = [(&ann, None)];

        let start = Instant::now();
        let vote = feed.find_vote(&ann, &sealed, &creators, start + SECRET_WAIT);
        let written = async {
            sleep(SECRET_WAIT / 2).await;
            device.put_msg_secret(ANN, ANN, "P1", &SECRET).await
        };
        let (vote, written) = tokio::join!(vote, written);
        written.unwrap();
        assert_eq!(vote.unwrap().unwrap().poll.as_str(), "P1");
        assert!(start.elapsed() >= SECRET_WAIT);
    }

    #[tokio::test]
    async fn a_reader_that_panics_does_not_end_normally() {
        let mut whole = Reader::start(|results| results.blocking_send(1).unwrap());
        assert_eq!(whole.next().await, Ok(Some(1)));
        assert_eq!(whole.next().await, Ok(None));

        let mut broken = Reader::start(|results| {
            results.blocking_send(1).unwrap();
            panic!("the reader broke");
        });
        assert_eq!(broken.next().await, Ok(Some(1)));
        assert_eq!(broken.next().await, Err(Unconfirmed::Stopped));
    }
}

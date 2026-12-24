//! Turns the events of the pinned WhatsApp client into the events of `shared/whatsapp-wire.ts`.
//!
//! Everything here is pure: it stores nothing, sends nothing and logs nothing. `None` means that an
//! event has nothing to store, so the caller may confirm it to WhatsApp.

mod addon;
mod chat;
mod history;
mod message;

use std::sync::Arc;
use std::time::Duration;

use whatsapp_rust::protobuf::Message as _;
use whatsapp_rust::types::events::{
    DecryptFailMode, Event as ClientEvent, InboundMessage, UndecryptableMessage,
};
use whatsapp_rust::types::message::{
    EditAttribute, MessageCategory, MessageInfo, MessageSource, PollType, StanzaMessageType,
};
use whatsapp_rust::wacore_binary::JidExt as _;
use whatsapp_rust::waproto::whatsapp as wa;
use whatsapp_rust::{Jid as ClientJid, Timestamp};

pub use addon::SealedVote;
pub use chat::{group, incoming_call, missed_call, newsletter, post, receipts};
pub use history::{History, Unreadable};

use crate::client::device_gone;
use crate::command::{Jid, MessageId, Time};
use crate::event::{Event, Kind, Message, Newsletter, Reaction, State};
use crate::media::RemoteFile;
use addon::{Addon, distinct};
use message::{Envelope, open};

const LAST_MOMENT: i64 = Time::LAST;

/// Makes the handle by which the server names a file. `None` when the file gets none.
pub type Refer = Arc<dyn Fn(&RemoteFile) -> Option<String> + Send + Sync>;

/// The linked account: its addresses, of which WhatsApp uses either one, depending on the chat, and the
/// handles of its files.
#[derive(Clone)]
pub struct Account {
    pub phone: ClientJid,
    pub lid: Option<ClientJid>,
    pub refer: Refer,
}

impl Account {
    fn is(&self, person: &ClientJid) -> bool {
        let person = person.to_user_jid();
        person == self.phone.to_user_jid()
            || self
                .lid
                .as_ref()
                .is_some_and(|lid| person == lid.to_user_jid())
    }

    /// The other address of the account, when `person` is one of its two.
    fn other(&self, person: &ClientJid) -> Option<&ClientJid> {
        let person = person.to_user_jid();
        let lid = self.lid.as_ref()?;
        if person == self.phone.to_user_jid() {
            Some(lid)
        } else {
            (person == lid.to_user_jid()).then_some(&self.phone)
        }
    }

    /// The other address of a sender, when WhatsApp or the account tells it.
    fn alias<'a>(&'a self, source: &'a MessageSource) -> Option<&'a ClientJid> {
        let told = source.sender_alt.as_ref();
        told.or_else(|| self.other(&source.sender))
    }

    /// Every address of the account, `first` before the others.
    fn addresses(&self, first: &ClientJid) -> Vec<ClientJid> {
        distinct([Some(first), Some(&self.phone), self.lid.as_ref()])
    }

    /// The addresses of the account as a mention names them.
    pub fn own_addresses(&self) -> Vec<Jid> {
        let own = [Some(&self.phone), self.lid.as_ref()];
        distinct(own).iter().filter_map(address).collect()
    }

    /// The address that the account has in `chat`.
    fn sender_in(&self, chat: &ClientJid) -> &ClientJid {
        match &self.lid {
            Some(lid) if chat.is_lid() => lid,
            _ => &self.phone,
        }
    }
}

/// What a live message becomes.
pub enum Arrived {
    Message(Message),
    Post(Newsletter),
    Reaction(Reaction),
    Vote(SealedVote),
}

/// A message that arrived now, or that waited for this device.
///
/// A status update gives `None`, also one that a person posted to a group.
///
/// The client acknowledges a channel post before it gives it to anyone, so a post cannot wait for the store
/// like a chat message. One that is lost must be read from the channel again.
///
/// A message to a broadcast list belongs to the chat with its sender. One that the account sent to a list
/// of its own has no single chat and gives `None`.
pub fn message(arrived: &InboundMessage, account: &Account) -> Option<Arrived> {
    let info = &arrived.info;
    let source = &info.source;
    if is_status(info) {
        return None;
    }
    let at = moment(info.timestamp)?;
    let chat = chat_of(source)?;
    let post = chat.is_newsletter();
    if !post && let Some(addon) = addon(arrived, chat, at, account) {
        return addon;
    }
    let envelope = Envelope {
        chat,
        chat_alt: recipient_alias(source),
        // A channel post can have only the number that the server gave it.
        id: match info.newsletter_server_id {
            Some(server_id) if info.id.is_empty() => server_id.to_string(),
            _ => info.id.to_string(),
        },
        // A channel does not say who wrote a post.
        sender: if post { chat } else { &source.sender },
        sender_alt: account.alias(source).filter(|_| !post),
        from_me: source.is_from_me,
        at,
        by_admin: chat.is_group() && info.edit == EditAttribute::AdminRevoke,
        expires_at: arrived
            .ephemeral_expiration
            .and_then(|seconds| expiry(at, seconds)),
        answers: arrived
            .comment_target
            .as_ref()
            .and_then(|parent| parent.id.as_deref()),
        live: true,
    };
    // A channel names the post in the envelope, and its new content is not inside a protocol message.
    let message = match info.edit {
        EditAttribute::AdminRevoke if post => envelope.deleted(),
        EditAttribute::AdminEdit if post => envelope.edited(&envelope.id, &arrived.message),
        _ => envelope.message(&arrived.message, account),
    }?;
    Some(if post {
        Arrived::Post(Newsletter {
            chat: message.chat.clone(),
            title: None,
            role: None,
            post: Some(message),
            reactions: None,
        })
    } else {
        Arrived::Message(message)
    })
}

/// `None` when the message is more than a reaction or a change to a poll, or neither. The inner `None` is one that has nothing
/// to store.
fn addon(
    arrived: &InboundMessage,
    chat: &ClientJid,
    at: i64,
    account: &Account,
) -> Option<Option<Arrived>> {
    let opened = open(&arrived.message)?;
    if opened.is_message() {
        return None;
    }
    let addon = Addon {
        chat,
        source: &arrived.info.source,
        at,
    };
    let result = if let Some(reaction) = opened.content.reaction_message.as_option() {
        addon.reaction(reaction, account).map(Arrived::Reaction)
    } else {
        let update = opened.content.poll_update_message.as_option()?;
        addon.vote(update, account).map(Arrived::Vote)
    };
    Some(result.filter(|_| !opened.group_status))
}

/// The notice of a message that WhatsApp never gives to a linked device: a view-once message, and one
/// from a bot or from a business that hosts its chats elsewhere. The client confirms these itself.
///
/// `None` for every other message that the client cannot decrypt: WhatsApp or the phone can still send
/// that one, so it must not be confirmed because of this result.
pub fn unavailable_notice(notice: &UndecryptableMessage) -> Option<Message> {
    if !notice.is_unavailable
        || !notice.unavailable_type.is_unrecoverable_fanout()
        || is_status(&notice.info)
    {
        return None;
    }
    unreadable(&notice.info)
}

/// For how many seconds the client asks the phone for a message that WhatsApp withheld from this device.
const PHONE_IS_ASKED: i64 = 14 * 24 * 60 * 60;

/// What to expect of a message that the client could not read.
#[derive(Debug, PartialEq, Eq)]
pub enum Expected {
    /// Nobody sends it to this device, and the client confirms it.
    Nothing,
    /// The phone or its sender can still send it.
    Message,
}

/// `None` when the message would not show in a chat: a status update, a stanza between the devices of the
/// account, and a reaction, a vote or a change of another message.
pub fn expected(notice: &UndecryptableMessage, now: Timestamp) -> Option<Expected> {
    if unavailable_notice(notice).is_some() {
        return Some(Expected::Nothing);
    }
    let info = &notice.info;
    let is_addon = matches!(info.r#type, Some(StanzaMessageType::Reaction))
        || info.meta().poll_type == Some(PollType::Vote)
        || info.edit != EditAttribute::Empty;
    if is_addon
        || is_status(info)
        || info.category == MessageCategory::Peer
        || notice.decrypt_fail_mode == DecryptFailMode::Hide
    {
        return None;
    }
    unreadable(info)?;
    let is_old = now.as_secs() - info.timestamp.as_secs() > PHONE_IS_ASKED;
    Some(if notice.is_unavailable && is_old {
        Expected::Nothing
    } else {
        Expected::Message
    })
}

/// The ids of the messages that the phone was asked for and does not have in a readable form either.
pub fn not_found(answer: &InboundMessage) -> Vec<String> {
    let source = &answer.info.source;
    // Everybody can send such an answer, and only the one of the phone counts.
    if !source.is_from_me || source.sender.device != 0 {
        return Vec::new();
    }
    let protocol = answer.message.protocol_message.as_option();
    let results = protocol
        .and_then(|protocol| {
            protocol
                .peer_data_operation_request_response_message
                .as_option()
        })
        .map_or(&[][..], |answer| &answer.peer_data_operation_result);
    let found = results.iter().filter_map(|result| {
        let resend = result.placeholder_message_resend_response.as_option()?;
        let bytes = resend.web_message_info_bytes.as_deref()?;
        wa::WebMessageInfo::decode_from_slice(bytes).ok()
    });
    found
        .filter(|found| !found.message.is_set())
        .filter_map(|found| found.key.into_option()?.id)
        .collect()
}

/// If a message is a status update, also one that a person posted to a group.
pub(crate) fn is_status(info: &MessageInfo) -> bool {
    info.is_status_stanza || info.meta().is_group_status
}

/// The message without a body that takes the place of one that nobody can read.
pub(crate) fn unreadable(info: &MessageInfo) -> Option<Message> {
    let source = &info.source;
    Some(Message {
        chat: address(chat_of(source)?)?,
        chat_alt: recipient_alias(source).and_then(address),
        id: message_id(&info.id)?,
        sender: address(&source.sender)?,
        sender_alt: source.sender_alt.as_ref().and_then(address),
        from_me: source.is_from_me,
        at: moment(info.timestamp)?,
        kind: Kind::Unsupported,
        text: None,
        quoted: None,
        mentions: Vec::new(),
        media: None,
        change: None,
        expires_at: None,
    })
}

/// How the connection of a number changed. A pause counts from `now`.
pub fn connection<'a>(number: &'a str, event: &ClientEvent, now: Timestamp) -> Option<Event<'a>> {
    let mut until = None;
    let state = match event {
        ClientEvent::Connected(_) => State::Connected,
        ClientEvent::Disconnected(_) | ClientEvent::StreamReplaced(_) => State::Disconnected,
        ClientEvent::LoggedOut(end) if device_gone(end) => State::LoggedOut,
        // The device may still be linked, so its keys and chats must stay.
        ClientEvent::LoggedOut(_) => State::Disconnected,
        ClientEvent::TemporaryBan(ban) => {
            // Whole seconds, because a `Timestamp` refuses a finer duration.
            let pause = Duration::from_secs(ban.expire.as_secs());
            until = now.checked_add(pause).and_then(moment);
            State::Paused
        }
        ClientEvent::ClientOutdated(_) => return Some(Event::Outdated),
        _ => return None,
    };
    Some(Event::Status {
        number,
        state,
        until,
    })
}

/// The status updates, or a list that sends one message to many chats. Neither is a chat.
fn is_broadcast(chat: &ClientJid) -> bool {
    chat.is_status_broadcast() || chat.is_broadcast_list()
}

/// The other address of the person who gets a message of the account, when WhatsApp tells it.
fn recipient_alias(source: &MessageSource) -> Option<&ClientJid> {
    let other = source.recipient_alt.as_ref();
    other.filter(|_| source.is_from_me && !source.is_group)
}

/// The chat in which a person sees a message.
fn chat_of(source: &MessageSource) -> Option<&ClientJid> {
    if !is_broadcast(&source.chat) {
        return Some(&source.chat);
    }
    (source.chat.is_broadcast_list() && !source.is_from_me).then_some(&source.sender)
}

/// An address without the device, so that all devices of a person are one sender.
fn address(jid: &ClientJid) -> Option<Jid> {
    Jid::try_from(jid.to_user_jid().to_string()).ok()
}

fn message_id(id: &str) -> Option<MessageId> {
    MessageId::try_from(id.to_owned()).ok()
}

fn moment(time: Timestamp) -> Option<i64> {
    let time = time.as_millis();
    (0..=LAST_MOMENT).contains(&time).then_some(time)
}

fn expiry(from: i64, seconds: u32) -> Option<i64> {
    let end = from.checked_add(i64::from(seconds) * 1000)?;
    (seconds > 0 && end <= LAST_MOMENT).then_some(end)
}

/// The start of `text`, at most `longest` UTF-16 units and never half a character. `None` when empty.
fn cut(text: &str, longest: usize) -> Option<String> {
    let mut units = 0;
    let end = text
        .char_indices()
        .find(|(_, character)| {
            units += character.len_utf16();
            units > longest
        })
        .map_or(text.len(), |(at, _)| at);
    (end > 0).then(|| text[..end].to_owned())
}

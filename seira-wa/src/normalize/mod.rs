//! Turns the events of the pinned WhatsApp client into the events of `shared/whatsapp-wire.ts`.
//!
//! Everything here is pure: it stores nothing, sends nothing and logs nothing. `None` means that an
//! event has nothing to store, so the caller may confirm it to WhatsApp.
//!
//! The wire contract has no place for a reaction or a poll vote in a chat, so those give `None`.

mod chat;
mod history;
mod message;

use std::time::Duration;

use whatsapp_rust::types::events::{
    Event as ClientEvent, InboundMessage, UnavailableType, UndecryptableMessage,
};
use whatsapp_rust::wacore_binary::JidExt as _;
use whatsapp_rust::{Jid as ClientJid, Timestamp};

pub use chat::{group, incoming_call, missed_call, newsletter, receipts};
pub use history::{History, Unreadable};

use crate::client::device_gone;
use crate::command::{Jid, MessageId};
use crate::event::{Event, Kind, Message, Newsletter, State};
use message::Envelope;

/// The latest moment that the wire contract allows: the last one that a JavaScript date can hold.
const LAST_MOMENT: i64 = 8_640_000_000_000_000;

/// The addresses of the linked account. WhatsApp uses either one, depending on the chat.
#[derive(Clone)]
pub struct Account {
    pub phone: ClientJid,
    pub lid: Option<ClientJid>,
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
}

/// A message that arrived now, or that waited for this device.
///
/// A status update gives `None`, also one that a person posted to a group.
///
/// The client acknowledges a channel post before it gives it to anyone, so a post cannot wait for the store
/// like a chat message. One that is lost must be read from the channel again.
pub fn message(arrived: &InboundMessage, account: &Account) -> Option<Arrived> {
    let info = &arrived.info;
    let source = &info.source;
    if info.is_status_stanza || info.meta().is_group_status {
        return None;
    }
    let at = moment(info.timestamp)?;
    let post = source.chat.is_newsletter();
    let envelope = Envelope {
        chat: &source.chat,
        // A channel post can have only the number that the server gave it.
        id: match info.newsletter_server_id {
            Some(server_id) if info.id.is_empty() => server_id.to_string(),
            _ => info.id.to_string(),
        },
        // A channel does not say who wrote a post.
        sender: if post { &source.chat } else { &source.sender },
        from_me: source.is_from_me,
        at,
        by_admin: source.chat.is_group()
            && info.edit == whatsapp_rust::types::message::EditAttribute::AdminRevoke,
        expires_at: arrived
            .ephemeral_expiration
            .and_then(|seconds| expiry(at, seconds)),
        answers: arrived
            .comment_target
            .as_ref()
            .and_then(|parent| parent.id.as_deref()),
    };
    let message = envelope.message(&arrived.message, account)?;
    Some(if post {
        Arrived::Post(Newsletter {
            chat: message.chat.clone(),
            title: None,
            role: None,
            post: Some(message),
        })
    } else {
        Arrived::Message(message)
    })
}

/// WhatsApp never gives a linked device the content of a view-once message, only a notice of it.
///
/// `None` for every other message that the client cannot decrypt: WhatsApp can still send that one
/// again, so it must not be confirmed because of this result.
pub fn view_once_notice(notice: &UndecryptableMessage) -> Option<Message> {
    let info = &notice.info;
    let source = &info.source;
    if !notice.is_unavailable
        || notice.unavailable_type != UnavailableType::ViewOnce
        || info.is_status_stanza
        || info.meta().is_group_status
        || is_status(&source.chat)
    {
        return None;
    }
    Some(Message {
        chat: address(&source.chat)?,
        id: message_id(&info.id)?,
        sender: address(&source.sender)?,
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

/// The chat that holds status updates. Seira never stores one.
fn is_status(chat: &ClientJid) -> bool {
    chat.is_status_broadcast()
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

//! The older messages that the phone sends after a link, or on request.

use std::collections::VecDeque;
use std::error::Error;
use std::fmt;

use whatsapp_rust::protobuf::Enumeration;
use whatsapp_rust::types::events::LazyHistorySync;
use whatsapp_rust::wacore::history_sync::HistorySyncStream;
use whatsapp_rust::wacore::proto_helpers::MessageExt as _;
use whatsapp_rust::wacore_binary::JidExt as _;
use whatsapp_rust::waproto::whatsapp as wa;
use whatsapp_rust::waproto::whatsapp::message::HistorySyncType;
use whatsapp_rust::waproto::whatsapp::web_message_info::StubType;
use whatsapp_rust::{Jid as ClientJid, Timestamp};

use super::message::Envelope;
use super::{Account, expiry, is_broadcast, moment};
use crate::event::{HistoryBatch, Message};
use crate::stdio::MAX_FRAME_BYTES;

/// `WA_MAX_HISTORY_BATCH` in `shared/whatsapp-wire.ts`.
const MAX_MESSAGES: usize = 100;
/// The room for messages in one frame. The other fields of the frame need less than the rest.
const MAX_BYTES: usize = MAX_FRAME_BYTES - 4096;

/// The history that the phone sent is damaged. Nothing after the last batch can be read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Unreadable;

impl fmt::Display for Unreadable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("cannot read the history from the phone")
    }
}

impl Error for Unreadable {}

/// The batches of one part of the history, each small enough for one frame.
///
/// It keeps one chat in memory at a time, not the whole part. Reading takes real work: do not call
/// `next` for a large part on a thread that must stay responsive.
///
/// `last` is true on the final batch of a request, and of a part with which the phone reports 100%.
/// WhatsApp counts to 100% again for each kind of history, so a later import can follow.
pub struct History<'a> {
    chats: HistorySyncStream<'a>,
    account: &'a Account,
    /// Messages that no batch holds yet, with their size in a frame.
    waiting: VecDeque<(Message, usize)>,
    progress: Option<f64>,
    completes: bool,
    read: bool,
    ended: bool,
}

impl<'a> History<'a> {
    /// `None` when this part of the history holds no messages, only names or settings.
    pub fn new(part: &'a LazyHistorySync, account: &'a Account) -> Option<Self> {
        let requested = match HistorySyncType::from_i32(part.sync_type())? {
            HistorySyncType::INITIAL_BOOTSTRAP
            | HistorySyncType::RECENT
            | HistorySyncType::FULL => false,
            HistorySyncType::ON_DEMAND => true,
            _ => return None,
        };
        let progress = part.progress().map(|percent| percent.min(100));
        Some(Self {
            chats: part.stream(),
            account,
            waiting: VecDeque::new(),
            progress: progress.map(|percent| f64::from(percent) / 100.0),
            completes: requested || progress == Some(100),
            read: false,
            ended: false,
        })
    }

    /// Reads chats until a batch is full and one more message waits, or until the end. So the batch
    /// before the end knows that it is the last one.
    fn fill(&mut self) -> Result<(), Unreadable> {
        let mut bytes: usize = self.waiting.iter().map(|(_, size)| size).sum();
        while !self.read && self.waiting.len() <= MAX_MESSAGES && bytes <= MAX_BYTES {
            let Some(chat) = self.chats.next_conversation().map_err(|_| Unreadable)? else {
                self.read = true;
                break;
            };
            for message in messages(&chat, self.account) {
                let size = serde_json::to_vec(&message).map_or(0, |json| json.len()) + 1;
                bytes += size;
                self.waiting.push_back((message, size));
            }
        }
        Ok(())
    }
}

impl Iterator for History<'_> {
    type Item = Result<HistoryBatch, Unreadable>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.ended {
            return None;
        }
        if let Err(unreadable) = self.fill() {
            self.ended = true;
            return Some(Err(unreadable));
        }
        let mut messages = Vec::new();
        let mut room = MAX_BYTES;
        while messages.len() < MAX_MESSAGES
            && let Some((message, size)) = self.waiting.pop_front_if(|(_, size)| *size <= room)
        {
            room -= size;
            messages.push(message);
        }
        self.ended = self.read && self.waiting.is_empty();
        Some(Ok(HistoryBatch {
            messages,
            last: self.ended && self.completes,
            progress: self.progress,
        }))
    }
}

fn messages(chat: &wa::Conversation, account: &Account) -> Vec<Message> {
    let Ok(address) = chat.id.parse::<ClientJid>() else {
        return Vec::new();
    };
    if is_broadcast(&address) {
        return Vec::new();
    }
    let messages = chat.messages.iter();
    messages
        .filter_map(|entry| message(&address, entry.message.as_option()?, account))
        .collect()
}

fn message(chat: &ClientJid, stored: &wa::WebMessageInfo, account: &Account) -> Option<Message> {
    let key = stored.key.as_option()?;
    let from_me = key.from_me == Some(true);
    let named = stored.participant.as_deref().or(key.participant.as_deref());
    let named = named.and_then(|person| person.parse::<ClientJid>().ok());
    let sender = match &named {
        Some(person) if chat.is_group() => person,
        _ if from_me => account.sender_in(chat),
        // Without a name the author of a group message is not known.
        _ if chat.is_group() => return None,
        _ => chat,
    };
    let at = moment(seconds(stored.message_timestamp?)?)?;
    let content = stored.message.as_option();
    let envelope = Envelope {
        chat,
        chat_alt: None,
        id: key.id.clone()?,
        sender,
        sender_alt: account.other(sender),
        from_me,
        at,
        by_admin: false,
        expires_at: match stored.ephemeral_duration {
            Some(duration) => {
                let start = stored.ephemeral_start_timestamp.and_then(seconds);
                expiry(start.and_then(moment).unwrap_or(at), duration)
            }
            None => content
                .and_then(|content| content.context_info()?.expiration)
                .and_then(|duration| expiry(at, duration)),
        },
        answers: None,
        live: false,
    };
    if let Some(StubType::REVOKE | StubType::ADMIN_REVOKE) = stored.message_stub_type {
        return envelope.deleted();
    }
    envelope.message(content?, account)
}

fn seconds(seconds: u64) -> Option<Timestamp> {
    Timestamp::from_secs(i64::try_from(seconds).ok()?)
}

//! The events that this process sends, as `shared/whatsapp-wire.ts` defines them.
//!
//! No type here implements `Debug`: an event can carry pairing codes, messages and phone numbers, so it
//! must not reach a log.

use serde::Serialize;

use crate::backend::BackendError;
use crate::command::{Jid, MessageId};

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event<'a> {
    Result {
        id: &'a str,
        number: &'a str,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<ResultError>,
        /// The message that `send` made.
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<&'a MessageId>,
    },
    /// `code` is pairing material: never log it.
    Qr {
        id: &'a str,
        number: &'a str,
        code: &'a str,
        expires_in: u16,
    },
    /// `code` is pairing material: never log it.
    PairCode {
        id: &'a str,
        number: &'a str,
        code: &'a str,
        expires_in: u16,
    },
    Status {
        number: &'a str,
        state: State,
        /// When a pause ends, in milliseconds since the Unix epoch.
        #[serde(skip_serializing_if = "Option::is_none")]
        until: Option<i64>,
    },
    /// The addresses of the number itself. It comes before each `connected`.
    Account {
        number: &'a str,
        addresses: &'a [Jid],
    },
    Msg {
        number: &'a str,
        eid: &'a str,
        source: Source,
        message: &'a Message,
    },
    Receipt {
        number: &'a str,
        #[serde(flatten)]
        receipt: &'a Receipt,
    },
    History {
        number: &'a str,
        eid: &'a str,
        /// The `history_request` that this batch answers.
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<&'a str>,
        #[serde(flatten)]
        batch: &'a HistoryBatch,
    },
    Group {
        number: &'a str,
        #[serde(flatten)]
        group: &'a Group,
    },
    Newsletter {
        number: &'a str,
        eid: &'a str,
        #[serde(flatten)]
        newsletter: &'a Newsletter,
    },
    Call {
        number: &'a str,
        eid: &'a str,
        #[serde(flatten)]
        call: &'a Call,
    },
    Reaction {
        number: &'a str,
        eid: &'a str,
        #[serde(flatten)]
        reaction: &'a Reaction,
    },
    PollVote {
        number: &'a str,
        eid: &'a str,
        #[serde(flatten)]
        vote: &'a PollVote,
    },
    Outdated,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ResultError {
    NotLinked,
    NotFound,
    Invalid,
    Rejected,
    RateLimited,
    TooLarge,
    Failed,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Pairing,
    Connected,
    Disconnected,
    LoggedOut,
    Paused,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Live,
    History,
}

/// One message, or a later change to one.
#[derive(Serialize)]
pub struct Message {
    pub chat: Jid,
    /// The other address of the person who gets a message of the account in a direct chat.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat_alt: Option<Jid>,
    pub id: MessageId,
    /// The author. For a delete this is the author of the deleted message, who is not always the person
    /// that deleted it.
    pub sender: Jid,
    /// The other address of the author: a person has a phone-number address and a LID.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender_alt: Option<Jid>,
    pub from_me: bool,
    pub at: i64,
    pub kind: Kind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quoted: Option<MessageId>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<Jid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<Media>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub change: Option<Change>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Text,
    Image,
    Video,
    Audio,
    Voice,
    Document,
    Sticker,
    Location,
    Contact,
    Poll,
    Call,
    /// A message that this process cannot read. It has no body.
    Unsupported,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Change {
    Edit,
    Delete,
}

#[derive(Serialize)]
pub struct Media {
    pub mime: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    /// Names the file in a `download` command. It holds no address and no key that anyone else can read.
    #[serde(rename = "ref", skip_serializing_if = "Option::is_none")]
    pub reference: Option<String>,
}

/// The delivery state of messages that the number sent.
#[derive(Serialize)]
pub struct Receipt {
    pub chat: Jid,
    pub ids: Vec<MessageId>,
    pub status: Delivery,
    pub at: i64,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Delivery {
    Delivered,
    Read,
    Played,
}

#[derive(Serialize)]
pub struct HistoryBatch {
    pub messages: Vec<Message>,
    pub last: bool,
    /// 0 to 1.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<f64>,
}

#[derive(Serialize)]
pub struct Group {
    pub chat: Jid,
    pub kind: GroupKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<Jid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_count: Option<u32>,
    /// Absent when the list of members does not show it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub we_admin: Option<bool>,
    pub admins_only: bool,
    pub ephemeral_secs: u32,
    /// Absent when the list is not complete.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub members: Option<Vec<Member>>,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GroupKind {
    Group,
    Community,
    Announcement,
}

#[derive(Serialize)]
pub struct Member {
    pub member: Jid,
    pub role: MemberRole,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MemberRole {
    Member,
    Admin,
    Owner,
}

/// A channel, or a new post in it.
#[derive(Serialize)]
pub struct Newsletter {
    pub chat: Jid,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<ChannelRole>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post: Option<Message>,
    /// Absent when they are not known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reactions: Option<Vec<ReactionCount>>,
}

#[derive(Serialize)]
pub struct ReactionCount {
    pub emoji: String,
    pub count: u64,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChannelRole {
    Owner,
    Admin,
    Subscriber,
    Guest,
}

#[derive(Serialize)]
pub struct Call {
    pub chat: Jid,
    pub id: MessageId,
    pub at: i64,
    pub video: bool,
    pub event: CallEvent,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CallEvent {
    Offer,
    Missed,
}

/// What one person feels about a message now. It replaces the earlier reaction of that person.
#[derive(Serialize)]
pub struct Reaction {
    pub chat: Jid,
    pub message: MessageId,
    pub sender: Jid,
    /// The other address of that person.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender_alt: Option<Jid>,
    /// `None` when the person took the reaction back.
    pub emoji: Option<String>,
    pub at: i64,
}

/// What one person chooses in a poll now. It replaces the earlier vote of that person.
#[derive(Serialize)]
pub struct PollVote {
    pub chat: Jid,
    pub poll: MessageId,
    pub voter: Jid,
    /// The other address of that person.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub voter_alt: Option<Jid>,
    /// The SHA-256 of the name of each option, in order and without copies. Empty when the person took the
    /// vote back.
    pub options: Vec<String>,
    pub at: i64,
}

impl From<BackendError> for ResultError {
    fn from(error: BackendError) -> Self {
        match error {
            BackendError::NotLinked => Self::NotLinked,
            BackendError::NotFound => Self::NotFound,
            BackendError::Invalid => Self::Invalid,
            BackendError::Rejected => Self::Rejected,
            BackendError::RateLimited => Self::RateLimited,
            BackendError::TooLarge => Self::TooLarge,
            BackendError::CodeExpired
            | BackendError::Cancelled
            | BackendError::Unavailable
            | BackendError::Failed => Self::Failed,
        }
    }
}

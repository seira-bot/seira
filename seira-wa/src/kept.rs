//! The form in which this process keeps a message that WhatsApp does not send again. It holds what
//! [`crate::normalize`] reads and nothing else. The bytes have the content of the message, so only
//! [`crate::session::Sessions`] may take them: it seals them.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use whatsapp_rust::protobuf::Message as _;
use whatsapp_rust::types::events::{Event as ClientEvent, InboundMessage};
use whatsapp_rust::types::message::{EditAttribute, MessageInfo, MessageSource};
use whatsapp_rust::wacore_binary::JidExt as _;
use whatsapp_rust::waproto::whatsapp as wa;
use whatsapp_rust::{Jid, Timestamp};

use crate::normalize::{self, Expected};

pub enum Kept {
    /// A message that the phone sent again.
    Message(InboundMessage),
    /// The notice of a message that this device never gets.
    Notice(Arc<MessageInfo>),
}

#[derive(Serialize, Deserialize)]
struct Envelope {
    chat: String,
    sender: String,
    sender_alt: Option<String>,
    recipient_alt: Option<String>,
    from_me: bool,
    group: bool,
    id: String,
    /// In milliseconds since the Unix epoch.
    at: i64,
    edit: String,
    expiration: Option<u32>,
    /// The post that a comment answers.
    answers: Option<String>,
}

/// It ends the envelope, which is JSON on one line. A notice has none.
const END: u8 = b'\n';

/// What this process must keep of an event, because the client confirms it to WhatsApp without the hook.
/// `None` when the event has something else, or something that [`Kept::read`] would not give back.
pub fn unrepeated(event: &ClientEvent, now: Timestamp) -> Option<Vec<Vec<u8>>> {
    let messages: Vec<Vec<u8>> = match event {
        ClientEvent::Messages(batch) => batch
            .iter()
            // The posts of a channel are read again after each connection.
            .map(|arrived| (!arrived.info.source.chat.is_newsletter()).then_some(arrived))
            .collect::<Option<Vec<_>>>()?
            .into_iter()
            .filter(|arrived| !normalize::is_status(&arrived.info))
            .map(message)
            .collect::<Option<_>>()?,
        ClientEvent::UndecryptableMessage(notice)
            if normalize::expected(notice, now) == Some(Expected::Nothing) =>
        {
            vec![notice_of(&notice.info)?]
        }
        _ => return None,
    };
    let readable = messages.iter().all(|message| Kept::read(message).is_some());
    readable.then_some(messages)
}

/// What [`Kept::read`] turns into [`Kept::Notice`].
pub fn notice_of(info: &MessageInfo) -> Option<Vec<u8>> {
    envelope(info, None, None)
}

fn message(arrived: &InboundMessage) -> Option<Vec<u8>> {
    let target = arrived.comment_target.as_ref();
    let answers = target.and_then(|parent| parent.id.clone());
    let mut bytes = envelope(&arrived.info, arrived.ephemeral_expiration, answers)?;
    bytes.push(END);
    bytes.extend(arrived.message.encode_to_vec());
    Some(bytes)
}

fn envelope(
    info: &MessageInfo,
    expiration: Option<u32>,
    answers: Option<String>,
) -> Option<Vec<u8>> {
    let source = &info.source;
    let envelope = Envelope {
        chat: source.chat.to_string(),
        sender: source.sender.to_string(),
        sender_alt: source.sender_alt.as_ref().map(Jid::to_string),
        recipient_alt: source.recipient_alt.as_ref().map(Jid::to_string),
        from_me: source.is_from_me,
        group: source.is_group,
        id: info.id.to_string(),
        at: info.timestamp.as_millis(),
        edit: info.edit.to_string_val().to_owned(),
        expiration,
        answers,
    };
    serde_json::to_vec(&envelope).ok()
}

impl Kept {
    /// `None` when the bytes are not from [`unrepeated`].
    pub fn read(bytes: &[u8]) -> Option<Self> {
        let end = bytes.iter().position(|byte| *byte == END);
        let envelope = &bytes[..end.unwrap_or(bytes.len())];
        let envelope: Envelope = serde_json::from_slice(envelope).ok()?;
        let address = |address: Option<String>| address.map(|text| text.parse::<Jid>()).transpose();
        let source = MessageSource {
            chat: envelope.chat.parse().ok()?,
            sender: envelope.sender.parse().ok()?,
            sender_alt: address(envelope.sender_alt).ok()?,
            recipient_alt: address(envelope.recipient_alt).ok()?,
            is_from_me: envelope.from_me,
            is_group: envelope.group,
            ..Default::default()
        };
        let info = Arc::new(MessageInfo {
            source,
            id: envelope.id.as_str().into(),
            timestamp: Timestamp::from_millis(envelope.at)?,
            edit: EditAttribute::from(envelope.edit),
            ..Default::default()
        });
        let Some(end) = end else {
            return Some(Self::Notice(info));
        };
        let message = wa::Message::decode_from_slice(&bytes[end + 1..]).ok()?;
        let parent = envelope.answers.map(|id| {
            let mut parent = wa::MessageKey::default();
            parent.id = Some(id);
            Box::new(parent)
        });
        let message = InboundMessage::builder()
            .message(Arc::new(message))
            .info(info)
            .maybe_ephemeral_expiration(envelope.expiration)
            .maybe_comment_target(parent)
            .build();
        Some(Self::Message(message))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};
    use whatsapp_rust::types::events::{
        BatchOrigin, DecryptFailMode, MessageBatch, UnavailableType, UndecryptableMessage,
    };

    use super::*;
    use crate::normalize::{Account, Arrived};

    const ANN: &str = "10000000002:3@s.whatsapp.net";
    const TEAM: &str = "120363000000000001@g.us";
    const NEWS: &str = "120363000000000002@newsletter";
    const LIST: &str = "1700000000@broadcast";

    fn info(chat: &str) -> MessageInfo {
        let mut info = MessageInfo::default();
        info.source.chat = chat.parse().unwrap();
        info.source.sender = ANN.parse().unwrap();
        info.source.sender_alt = Some("20000000002:3@lid".parse().unwrap());
        info.source.is_group = chat == TEAM;
        info.id = "MSG1".into();
        info.timestamp = Timestamp::from_millis(1_700_000_000_123).unwrap();
        info
    }

    fn words() -> wa::Message {
        let mut message = wa::Message::default();
        message.conversation = Some("two\nlines".into());
        message
    }

    fn arrived(info: MessageInfo, message: wa::Message) -> InboundMessage {
        let mut parent = wa::MessageKey::default();
        parent.id = Some("POST1".into());
        InboundMessage::builder()
            .message(Arc::new(message))
            .info(Arc::new(info))
            .ephemeral_expiration(3600)
            .comment_target(Box::new(parent))
            .build()
    }

    fn now() -> Timestamp {
        Timestamp::from_millis(1_700_000_000_123).unwrap()
    }

    fn event(messages: &[InboundMessage]) -> ClientEvent {
        let batch = MessageBatch::builder()
            .messages(Arc::from(messages))
            .origin(BatchOrigin::Live)
            .build();
        ClientEvent::Messages(batch)
    }

    fn normal(arrived: &InboundMessage) -> Value {
        let account = Account {
            phone: "10000000001@s.whatsapp.net".parse().unwrap(),
            lid: None,
            refer: Arc::new(|_| None),
        };
        match normalize::message(arrived, &account) {
            Some(Arrived::Message(message)) => json!(message),
            _ => panic!("not a message"),
        }
    }

    #[test]
    fn a_kept_message_becomes_the_same_as_the_one_that_arrived() {
        let mut deleted = info(TEAM);
        deleted.edit = EditAttribute::AdminRevoke;
        let mut mine = info("10000000003@s.whatsapp.net");
        mine.source.is_from_me = true;
        for info in [info(ANN), info(TEAM), info(LIST), mine, deleted] {
            let first = arrived(info, words());
            let kept = unrepeated(&event(std::slice::from_ref(&first)), now()).unwrap();
            assert_eq!(kept.len(), 1);
            let Some(Kept::Message(second)) = Kept::read(&kept[0]) else {
                panic!("not a message");
            };
            let normal = normal(&second);
            assert_eq!(normal, self::normal(&first));
            assert_eq!(normal["at"], 1_700_000_000_123_i64);
            assert_eq!(normal["quoted"], "POST1");
            assert_eq!(normal["expires_at"], 1_700_003_600_123_i64);
            assert_eq!(second.message, first.message);
            // A vote needs the addresses in full, and the client looks up a secret with the chat.
            let (first, second) = (&first.info, &second.info);
            assert_eq!(json!(second.source), json!(first.source));
            assert_eq!(second.edit, first.edit);
        }
    }

    #[test]
    fn a_post_a_status_and_a_change_for_the_hook_are_not_kept() {
        let mut status = info(ANN);
        status.is_status_stanza = true;
        let status = arrived(status, words());
        let message = arrived(info(ANN), words());
        let kept = unrepeated(&event(&[status, message.clone()]), now()).unwrap();
        assert_eq!(kept.len(), 1);
        let post = arrived(info(NEWS), words());
        assert!(unrepeated(&event(&[post, message]), now()).is_none());

        let notice = |kind| {
            let notice = UndecryptableMessage::builder()
                .info(Arc::new(info(ANN)))
                .is_unavailable(true)
                .unavailable_type(kind)
                .decrypt_fail_mode(DecryptFailMode::Show)
                .build();
            unrepeated(&ClientEvent::UndecryptableMessage(notice), now())
        };
        let kept = notice(UnavailableType::ViewOnce).unwrap();
        let Some(Kept::Notice(read)) = Kept::read(&kept[0]) else {
            panic!("not a notice");
        };
        let unreadable = |info| json!(normalize::unreadable(info));
        assert_eq!(unreadable(&read), unreadable(&info(ANN)));
        // The phone still sends this one.
        assert!(notice(UnavailableType::Unknown).is_none());
        assert!(Kept::read(b"{}").is_none());
    }
}

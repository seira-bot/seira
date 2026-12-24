//! The content of one message.

use whatsapp_rust::Jid as ClientJid;
use whatsapp_rust::protobuf::{Message as _, RECURSION_LIMIT};
use whatsapp_rust::wacore::proto_helpers::MessageExt as _;
use whatsapp_rust::waproto::whatsapp as wa;
use whatsapp_rust::waproto::whatsapp::message::protocol_message::Type;

use super::{Account, address, cut, is_broadcast, message_id};
use crate::command::MAX_TEXT_UTF16_UNITS;
use crate::event::{Change, Kind, Media, Message};
use crate::media::{FileKind, Lock, RemoteFile};

const MAX_MENTIONS: usize = 256;
const MAX_MIME: usize = 127;
const MAX_FILE_NAME: usize = 255;
const MAX_FILE_SIZE: u64 = 1_000_000_000;

/// Who sent a message, where and when.
pub(super) struct Envelope<'a> {
    pub chat: &'a ClientJid,
    pub chat_alt: Option<&'a ClientJid>,
    pub id: String,
    pub sender: &'a ClientJid,
    pub sender_alt: Option<&'a ClientJid>,
    pub from_me: bool,
    pub at: i64,
    /// WhatsApp says that the sender deletes a message as an admin of the group.
    pub by_admin: bool,
    pub expires_at: Option<i64>,
    /// The message that this one answers, when its content does not say so.
    pub answers: Option<&'a str>,
    /// It arrived now, so nothing brings it again. In a history, an empty message is a line of the phone.
    pub live: bool,
}

impl Envelope<'_> {
    pub fn message(&self, message: &wa::Message, account: &Account) -> Option<Message> {
        let Opened {
            content,
            view_once,
            group_status,
        } = open(message)?;
        if is_broadcast(self.chat) || group_status {
            return None;
        }
        if let Some(protocol) = content.protocol_message.as_option() {
            // A type that is newer than the client looks like no type, so no type cannot mean a delete.
            return match protocol.r#type? {
                Type::REVOKE => self.delete(protocol.key.as_option()?, account),
                Type::MESSAGE_EDIT if !view_once => self.edited(
                    protocol.key.as_option()?.id.as_deref()?,
                    protocol.edited_message.as_option()?,
                ),
                _ => None,
            };
        }
        let mut result = self.of(&self.id)?;
        let Body {
            kind,
            text,
            media,
            file,
        } = match body(content) {
            Some(body) => body,
            None if self.live && is_unknown(content) => return Some(result),
            None => return None,
        };
        if view_once {
            // Its content must not reach a store. The kind alone tells the person what to open.
            result.kind = kind;
            return Some(result);
        }
        let context = content.context_info();
        result.kind = kind;
        result.text = text;
        result.media = media.map(|media| Media {
            reference: file.and_then(|file| (account.refer)(&file)),
            ..media
        });
        result.mentions = mentions(context);
        result.quoted = context
            .and_then(|context| context.stanza_id.as_deref())
            .or(self.answers)
            .and_then(message_id);
        Some(result)
    }

    /// The message itself is gone: the phone deleted its own copy, or a channel deleted a post.
    pub fn deleted(&self) -> Option<Message> {
        let mut result = self.of(&self.id)?;
        result.change = Some(Change::Delete);
        result.expires_at = None;
        Some(result)
    }

    /// Message `id` has new content. The sender of the edit is the author, so an edit cannot reach the
    /// message of another person.
    pub fn edited(&self, id: &str, message: &wa::Message) -> Option<Message> {
        let edited = open(message)?;
        if edited.view_once || edited.group_status {
            return None;
        }
        let Body { kind, text, .. } = body(edited.content)?;
        // The new text is unknown, and an edit without one would erase the old text.
        if matches!(kind, Kind::Unsupported) {
            return None;
        }
        let mut result = self.of(id)?;
        result.kind = kind;
        result.text = text;
        result.mentions = mentions(edited.content.context_info());
        result.change = Some(Change::Edit);
        Some(result)
    }

    /// A person deletes their own message, and an admin of a group also the message of a member.
    /// Everything else is refused: `key` is what the sender claims.
    fn delete(&self, key: &wa::MessageKey, account: &Account) -> Option<Message> {
        let claimed = key
            .participant
            .as_deref()
            .and_then(|person| person.parse::<ClientJid>().ok());
        let mut result = self.of(key.id.as_deref()?)?;
        if self.by_admin {
            let author = claimed?;
            result.sender = address(&author)?;
            result.sender_alt = account.other(&author).and_then(address);
            result.from_me = account.is(&author);
        } else if key.from_me != Some(true) {
            return None;
        }
        result.change = Some(Change::Delete);
        result.expires_at = None;
        Some(result)
    }

    fn of(&self, id: &str) -> Option<Message> {
        Some(Message {
            chat: address(self.chat)?,
            chat_alt: self.chat_alt.and_then(address),
            id: message_id(id)?,
            sender: address(self.sender)?,
            sender_alt: self.sender_alt.and_then(address),
            from_me: self.from_me,
            at: self.at,
            kind: Kind::Unsupported,
            text: None,
            quoted: None,
            mentions: Vec::new(),
            media: None,
            change: None,
            expires_at: self.expires_at,
        })
    }
}

/// A message without its wrappers, and what they and the content say about it.
pub(super) struct Opened<'a> {
    pub content: &'a wa::Message,
    /// The sender allows it to be seen once.
    pub view_once: bool,
    /// A status update that a person posted to a group.
    pub group_status: bool,
}

impl Opened<'_> {
    /// It has content of its own, or changes a message. A client can put a reaction next to that.
    pub fn is_message(&self) -> bool {
        self.content.protocol_message.is_set() || body(self.content).is_some()
    }
}

/// Opens the same wrappers as `get_base_message` of the client. That one does not say which wrappers it
/// opened, and `is_view_once` of the client looks into only two of them.
///
/// `None` for more levels than the client can decode.
pub(super) fn open(mut message: &wa::Message) -> Option<Opened<'_>> {
    let mut view_once = false;
    let mut group_status = false;
    'levels: for _ in 0..RECURSION_LIMIT {
        macro_rules! marked {
            ($($file:ident)*) => {
                $(message.$file.as_option().is_some_and(|file| file.view_once == Some(true)))||*
            };
        }
        view_once |= message.view_once_message.is_set()
            || message.view_once_message_v2.is_set()
            || message.view_once_message_v2_extension.is_set()
            || marked!(image_message video_message ptv_message audio_message extended_text_message);
        group_status |=
            message.group_status_message.is_set() || message.group_status_message_v2.is_set();

        macro_rules! unwrap {
            ($($wrapper:ident)*) => {
                $(if let Some(wrapper) = message.$wrapper.as_option()
                    && let Some(inside) = wrapper.message.as_option()
                {
                    message = inside;
                    continue 'levels;
                })*
            };
        }
        unwrap!(
            device_sent_message
            ephemeral_message
            view_once_message
            view_once_message_v2
            view_once_message_v2_extension
            document_with_caption_message
            group_mentioned_message
            bot_invoke_message
            associated_child_message
            poll_creation_option_image_message
            event_cover_image
            group_status_message
            group_status_message_v2
            group_status_mention_message
            status_add_yours
            status_mention_message
            question_message
            question_reply_message
            spoiler_message
            lottie_sticker_message
            audio_sticker_message
            limit_sharing_message
            newsletter_admin_profile_message
            newsletter_admin_profile_message_v2
            poll_creation_message_v4
            bot_forwarded_message
            edited_message
        );
        let context = message.context_info();
        return Some(Opened {
            content: message,
            view_once,
            group_status: group_status
                || context.is_some_and(|context| context.is_group_status == Some(true)),
        });
    }
    None
}

struct Body {
    kind: Kind,
    text: Option<String>,
    media: Option<Media>,
    file: Option<RemoteFile>,
}

/// `None` when the message changes another one in a way that the wire contract has no place for, or when
/// it has no content.
fn body(content: &wa::Message) -> Option<Body> {
    macro_rules! file {
        ($kind:expr, $type:ident, $file:expr, $text:expr, $name:expr) => {
            Body {
                kind: $kind,
                text: $text.as_deref().and_then(text),
                media: Some(Media {
                    mime: $file
                        .mimetype
                        .as_deref()
                        .and_then(|mime| cut(mime, MAX_MIME))
                        .unwrap_or_default(),
                    size: $file.file_length.unwrap_or(0).min(MAX_FILE_SIZE),
                    name: $name.and_then(|name: &str| cut(name, MAX_FILE_NAME)),
                    sha256: $file.file_sha256.as_deref().and_then(hex_sha256),
                    reference: None,
                }),
                file: remote(
                    FileKind::$type,
                    $file.direct_path.as_deref(),
                    $file.file_length,
                    $file.file_sha256.as_deref(),
                    $file.media_key.as_deref(),
                    $file.file_enc_sha256.as_deref(),
                ),
            }
        };
    }
    let plain = |kind, text| Body {
        kind,
        text,
        media: None,
        file: None,
    };

    Some(
        if let Some(words) = content
            .conversation
            .as_ref()
            .filter(|words| !words.is_empty())
        {
            plain(Kind::Text, text(words))
        } else if let Some(extended) = content.extended_text_message.as_option() {
            plain(Kind::Text, extended.text.as_deref().and_then(text))
        } else if let Some(image) = content.image_message.as_option() {
            file!(Kind::Image, Image, image, image.caption, None)
        } else if let Some(video) = content.video_message.as_option() {
            file!(Kind::Video, Video, video, video.caption, None)
        } else if let Some(video) = content.ptv_message.as_option() {
            file!(Kind::Video, Video, video, video.caption, None)
        } else if let Some(audio) = content.audio_message.as_option() {
            let kind = match audio.ptt {
                Some(true) => Kind::Voice,
                _ => Kind::Audio,
            };
            file!(kind, Audio, audio, None::<String>, None)
        } else if let Some(document) = content.document_message.as_option() {
            let name = document.file_name.as_deref().or(document.title.as_deref());
            file!(Kind::Document, Document, document, document.caption, name)
        } else if let Some(sticker) = content.sticker_message.as_option() {
            file!(Kind::Sticker, Sticker, sticker, None::<String>, None)
        } else if let Some(place) = content.location_message.as_option() {
            let spot = spot(place.degrees_latitude, place.degrees_longitude);
            let lines = [place.name.as_deref(), place.address.as_deref(), Some(&spot)];
            plain(Kind::Location, joined(lines.into_iter().flatten()))
        } else if let Some(place) = content.live_location_message.as_option() {
            let spot = spot(place.degrees_latitude, place.degrees_longitude);
            let lines = [place.caption.as_deref(), Some(&spot)];
            plain(Kind::Location, joined(lines.into_iter().flatten()))
        } else if let Some(contact) = content.contact_message.as_option() {
            plain(
                Kind::Contact,
                contact.display_name.as_deref().and_then(text),
            )
        } else if let Some(contacts) = content.contacts_array_message.as_option() {
            let names = contacts.contacts.iter();
            let names = names.filter_map(|contact| contact.display_name.as_deref());
            plain(Kind::Contact, joined(names))
        } else if let Some(poll) = poll(content) {
            let options = poll.options.iter();
            let options = options.filter_map(|option| option.option_name.as_deref());
            plain(
                Kind::Poll,
                joined(poll.name.as_deref().into_iter().chain(options)),
            )
        } else if content.call.is_set() || content.call_log_messsage.is_set() {
            plain(Kind::Call, None)
        } else if content.conversation.is_some() {
            plain(Kind::Text, None)
        } else if changes_another(content) || is_empty(content) {
            return None;
        } else {
            plain(Kind::Unsupported, None)
        },
    )
}

/// `None` when a part is missing, so that nobody could download the file.
fn remote(
    kind: FileKind,
    path: Option<&str>,
    size: Option<u64>,
    sha256: Option<&[u8]>,
    key: Option<&[u8]>,
    encrypted: Option<&[u8]>,
) -> Option<RemoteFile> {
    let lock = match key {
        Some(key) => Some(Lock {
            key: key.try_into().ok()?,
            sha256: encrypted?.try_into().ok()?,
        }),
        None => None,
    };
    Some(RemoteFile {
        kind,
        path: path?.to_owned(),
        size: size.unwrap_or(0),
        sha256: sha256?.try_into().ok()?,
        lock,
    })
}

fn poll(content: &wa::Message) -> Option<&wa::message::PollCreationMessage> {
    [
        &content.poll_creation_message,
        &content.poll_creation_message_v2,
        &content.poll_creation_message_v3,
        &content.poll_creation_message_v5,
        &content.poll_creation_message_v6,
    ]
    .into_iter()
    .find_map(|poll| poll.as_option())
}

fn changes_another(content: &wa::Message) -> bool {
    content.protocol_message.is_set()
        || content.reaction_message.is_set()
        || content.enc_reaction_message.is_set()
        || content.poll_update_message.is_set()
        || content.poll_add_option_message.is_set()
        || content.enc_event_response_message.is_set()
        || content.pin_in_chat_message.is_set()
        || content.keep_in_chat_message.is_set()
        || content.scheduled_call_edit_message.is_set()
        // The client decrypts an edit that it has the key of. This one it could not read.
        || content.secret_encrypted_message.is_set()
}

/// It has at most keys for the devices of the chat, and facts about the message itself.
fn is_empty(content: &wa::Message) -> bool {
    let mut rest = content.clone();
    rest.sender_key_distribution_message.take();
    rest.fast_ratchet_key_sender_key_distribution_message.take();
    rest.message_context_info.take();
    rest.group_root_key_share.take();
    rest.root_secret_distribute_message.take();
    // `==` treats an empty message of a kind like no message.
    rest.encoded_len() == 0
}

/// The client drops the fields that it does not know, so a kind of message that is newer than the client
/// looks empty. A message that brings a key is empty for a good reason.
fn is_unknown(content: &wa::Message) -> bool {
    !changes_another(content)
        && !content.sender_key_distribution_message.is_set()
        && !content
            .fast_ratchet_key_sender_key_distribution_message
            .is_set()
        && !content.group_root_key_share.is_set()
        && !content.root_secret_distribute_message.is_set()
}

fn text(text: &str) -> Option<String> {
    cut(text, MAX_TEXT_UTF16_UNITS)
}

fn joined<'a>(lines: impl Iterator<Item = &'a str>) -> Option<String> {
    let lines: Vec<&str> = lines.filter(|line| !line.is_empty()).collect();
    text(&lines.join("\n"))
}

fn spot(latitude: Option<f64>, longitude: Option<f64>) -> String {
    match (latitude, longitude) {
        (Some(latitude), Some(longitude)) => format!("{latitude}, {longitude}"),
        _ => String::new(),
    }
}

pub(super) fn hex_sha256(hash: &[u8]) -> Option<String> {
    (hash.len() == 32).then(|| hash.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn mentions(context: Option<&wa::ContextInfo>) -> Vec<crate::command::Jid> {
    let mentioned = context.map_or(&[][..], |context| &context.mentioned_jid);
    mentioned
        .iter()
        .filter_map(|person| address(&person.parse().ok()?))
        .take(MAX_MENTIONS)
        .collect()
}

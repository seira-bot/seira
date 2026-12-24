//! The commands that the Seira server sends, checked against `shared/whatsapp-wire.ts`.
//!
//! No type here implements `Debug`: a command can carry phone numbers and messages, so it must not
//! reach a log.

use std::fmt;
use std::marker::PhantomData;

use serde::de::value::MapAccessDeserializer;
use serde::de::{
    self, Deserialize, DeserializeOwned, Deserializer, IgnoredAny, IntoDeserializer, MapAccess,
    Visitor,
};

use crate::stdio::FrameError;

/// The longest text of one message in UTF-16 units: `WA_MAX_TEXT_CHARS` in `shared/whatsapp-wire.ts`.
pub const MAX_TEXT_UTF16_UNITS: usize = 65_536;

/// The most messages that one `history_request` asks for: `WA_MAX_HISTORY_REQUEST` in
/// `shared/whatsapp-wire.ts`.
pub const MAX_HISTORY_REQUEST: u8 = 50;

pub enum Command {
    Numbers(Numbers),
    LinkQr(LinkQr),
    LinkCode(LinkCode),
    Send(Send),
    Revoke(Revoke),
    Typing(Typing),
    HistoryRequest(HistoryRequest),
    Download(Download),
    Logout(Logout),
    Shutdown,
    Stored(Stored),
}

impl Command {
    /// Checks one frame, without its newline.
    ///
    /// An unknown, missing, repeated or null field and a value outside its limits all give
    /// [`FrameError::Invalid`].
    ///
    /// Half of a surrogate pair is valid in a JavaScript string but not in UTF-8. In the text of a
    /// message and in the fields of a file it becomes U+FFFD, so a message that is cut inside an
    /// emoji is still a valid command.
    pub fn parse(frame: &str) -> Result<Self, FrameError> {
        let Tag { kind } = fields(frame)?;
        Ok(match kind {
            Kind::Numbers => Self::Numbers(fields(frame)?),
            Kind::LinkQr => Self::LinkQr(fields(frame)?),
            Kind::LinkCode => Self::LinkCode(fields(frame)?),
            Kind::Send => {
                let send: Send = fields(frame)?;
                if (send.text.is_none() && send.media.is_none())
                    || send.quoted.is_some() != send.quoted_sender.is_some()
                {
                    return Err(FrameError::Invalid);
                }
                Self::Send(send)
            }
            Kind::Revoke => Self::Revoke(fields(frame)?),
            Kind::Typing => Self::Typing(fields(frame)?),
            Kind::HistoryRequest => Self::HistoryRequest(fields(frame)?),
            Kind::Download => Self::Download(fields(frame)?),
            Kind::Logout => Self::Logout(fields(frame)?),
            Kind::Shutdown => {
                let Shutdown { .. } = fields(frame)?;
                Self::Shutdown
            }
            Kind::Stored => Self::Stored(fields(frame)?),
        })
    }
}

fn fields<T: DeserializeOwned>(frame: &str) -> Result<T, FrameError> {
    match serde_json::from_str(frame) {
        Ok(Object(fields)) => Ok(fields),
        Err(_) => Err(FrameError::Invalid),
    }
}

#[derive(serde::Deserialize)]
struct Tag {
    #[serde(rename = "type", deserialize_with = "word")]
    kind: Kind,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Numbers,
    LinkQr,
    LinkCode,
    Send,
    Revoke,
    Typing,
    HistoryRequest,
    Download,
    Logout,
    Shutdown,
    Stored,
}

/// Every number that the server has.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Numbers {
    #[serde(rename = "type")]
    _type: IgnoredAny,
    pub numbers: Vec<OpaqueId>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LinkQr {
    #[serde(rename = "type")]
    _type: IgnoredAny,
    pub id: OpaqueId,
    pub number: OpaqueId,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LinkCode {
    #[serde(rename = "type")]
    _type: IgnoredAny,
    pub id: OpaqueId,
    pub number: OpaqueId,
    pub phone: Phone,
}

/// Carries `text`, `media` or both.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Send {
    #[serde(rename = "type")]
    _type: IgnoredAny,
    pub id: OpaqueId,
    pub number: OpaqueId,
    pub chat: Jid,
    /// The id that the new message gets. Without it the client chooses one.
    #[serde(default, deserialize_with = "not_null")]
    pub message: Option<MessageId>,
    #[serde(default, deserialize_with = "not_null")]
    pub text: Option<Text>,
    #[serde(default, deserialize_with = "not_null")]
    pub quoted: Option<MessageId>,
    /// The author of the message `quoted`.
    #[serde(default, deserialize_with = "not_null")]
    pub quoted_sender: Option<Jid>,
    #[serde(default, deserialize_with = "object")]
    pub media: Option<Media>,
}

/// A file that the server owns.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Media {
    pub path: MediaPath,
    pub mime: Mime,
    #[serde(default, deserialize_with = "not_null")]
    pub name: Option<FileName>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Revoke {
    #[serde(rename = "type")]
    _type: IgnoredAny,
    pub id: OpaqueId,
    pub number: OpaqueId,
    pub chat: Jid,
    pub message: MessageId,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Typing {
    #[serde(rename = "type")]
    _type: IgnoredAny,
    pub id: OpaqueId,
    pub number: OpaqueId,
    pub chat: Jid,
    #[serde(deserialize_with = "word")]
    pub state: TypingState,
}

#[derive(Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TypingState {
    Composing,
    Paused,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HistoryRequest {
    #[serde(rename = "type")]
    _type: IgnoredAny,
    pub id: OpaqueId,
    pub number: OpaqueId,
    pub chat: Jid,
    pub before: MessageId,
    pub before_at: Time,
    pub before_from_me: bool,
    pub count: HistoryCount,
}

/// Downloads the file of a message into a file that the server made.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Download {
    #[serde(rename = "type")]
    _type: IgnoredAny,
    pub id: OpaqueId,
    pub number: OpaqueId,
    /// The handle that this process gave with the message.
    #[serde(rename = "ref")]
    pub reference: MediaRef,
    pub path: MediaPath,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Logout {
    #[serde(rename = "type")]
    _type: IgnoredAny,
    pub id: OpaqueId,
    pub number: OpaqueId,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Shutdown {
    #[serde(rename = "type")]
    _type: IgnoredAny,
}

/// The server's answer to an event that carries an `eid`.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Stored {
    #[serde(rename = "type")]
    _type: IgnoredAny,
    pub number: OpaqueId,
    pub event: OpaqueId,
    #[serde(deserialize_with = "word")]
    pub outcome: Outcome,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    /// The message is in a durable transaction.
    Stored,
    /// The message was in the store before.
    Duplicate,
    /// The server dropped the message on purpose.
    Discarded,
    Failed,
}

/// A string whose value was checked when it was made.
macro_rules! checked_string {
    ($(#[$doc:meta])* $name:ident($from:literal), $fits:expr) => {
        $(#[$doc])*
        #[derive(Clone, PartialEq, Eq, Hash, serde::Deserialize, serde::Serialize)]
        #[serde(try_from = $from)]
        pub struct $name(String);

        impl $name {
            pub fn as_str(&self) -> &str {
                &self.0
            }

            fn checked(value: String) -> Result<Self, &'static str> {
                let fits: fn(&str) -> bool = $fits;
                if fits(&value) { Ok(Self(value)) } else { Err("outside the wire contract") }
            }
        }
    };
}

macro_rules! checked_utf8 {
    ($($name:ident),+) => {$(
        impl TryFrom<String> for $name {
            type Error = &'static str;
            fn try_from(value: String) -> Result<Self, Self::Error> {
                Self::checked(value)
            }
        }
    )+};
}

macro_rules! checked_javascript {
    ($($name:ident),+) => {$(
        impl TryFrom<JavaScriptString> for $name {
            type Error = &'static str;
            fn try_from(value: JavaScriptString) -> Result<Self, Self::Error> {
                Self::checked(value.0)
            }
        }
    )+};
}

checked_string!(
    /// An identifier that the server made. It carries no phone number, name or address.
    OpaqueId("String"),
    |value| is(value, 64, |byte| matches!(byte, b'_' | b'-'))
);
checked_string!(
    /// The address of a chat, group, channel or contact, as WhatsApp writes it.
    Jid("String"),
    |value| value.split_once('@').is_some_and(|(user, server)| {
        is(user, 96, |byte| matches!(byte, b'.' | b'_' | b':' | b'+' | b'-'))
            && (1..=32).contains(&server.len())
            && server.bytes().all(|byte| matches!(byte, b'a'..=b'z' | b'.'))
    })
);
checked_string!(MessageId("String"), |value| is(
    value,
    128,
    |byte| matches!(byte, b'.' | b'_' | b'-')
));
checked_string!(
    /// A phone number in digits. It is personal data: do not log it.
    Phone("String"),
    |value| (6..=15).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_digit())
);
checked_string!(Text("JavaScriptString"), |value| {
    (1..=MAX_TEXT_UTF16_UNITS).contains(&utf16_units(value))
});
checked_string!(MediaPath("JavaScriptString"), |value| {
    (1..=4096).contains(&utf16_units(value))
});
checked_string!(MediaRef("String"), |value| (1..=2048)
    .contains(&utf16_units(value)));
checked_string!(Mime("JavaScriptString"), |value| utf16_units(value) <= 127);
checked_string!(FileName("JavaScriptString"), |value| utf16_units(value)
    <= 255);

checked_utf8!(OpaqueId, Jid, MessageId, Phone, MediaRef);
checked_javascript!(Text, MediaPath, Mime, FileName);

/// 1 to `longest` ASCII letters, digits and bytes that `extra` allows.
fn is(value: &str, longest: usize, extra: fn(u8) -> bool) -> bool {
    (1..=longest).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || extra(byte))
}

fn utf16_units(value: &str) -> usize {
    value.encode_utf16().count()
}

/// 1 to [`MAX_HISTORY_REQUEST`] messages.
#[derive(Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(try_from = "f64")]
pub struct HistoryCount(u8);

impl HistoryCount {
    pub fn get(self) -> u8 {
        self.0
    }
}

impl TryFrom<f64> for HistoryCount {
    type Error = &'static str;

    /// JSON has one number type, so `5.0` is the integer 5.
    fn try_from(value: f64) -> Result<Self, Self::Error> {
        (1..=MAX_HISTORY_REQUEST)
            .find(|&count| f64::from(count) == value)
            .map(Self)
            .ok_or("outside the wire contract")
    }
}

/// Milliseconds since the Unix epoch, up to the last moment that a JavaScript date can hold.
#[derive(Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(try_from = "f64")]
pub struct Time(i64);

impl Time {
    pub const LAST: i64 = 8_640_000_000_000_000;

    pub fn as_millis(self) -> i64 {
        self.0
    }
}

impl TryFrom<f64> for Time {
    type Error = &'static str;

    fn try_from(value: f64) -> Result<Self, Self::Error> {
        // Every integer in this range is exact in an `f64`.
        if value.fract() == 0.0 && (0.0..=Self::LAST as f64).contains(&value) {
            Ok(Self(value as i64))
        } else {
            Err("outside the wire contract")
        }
    }
}

/// A JSON string in which each half of a surrogate pair became U+FFFD.
struct JavaScriptString(String);

impl<'de> Deserialize<'de> for JavaScriptString {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Bytes;
        impl Visitor<'_> for Bytes {
            type Value = JavaScriptString;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a string")
            }

            fn visit_bytes<E: de::Error>(self, bytes: &[u8]) -> Result<Self::Value, E> {
                let mut value = String::with_capacity(bytes.len());
                for chunk in bytes.utf8_chunks() {
                    value.push_str(chunk.valid());
                    // serde_json gives half a pair as three bytes, of which 0xED is always the first.
                    if chunk.invalid().first() == Some(&0xED) {
                        value.push(char::REPLACEMENT_CHARACTER);
                    }
                }
                Ok(JavaScriptString(value))
            }
        }
        // As bytes, because serde_json refuses half a surrogate pair in a string.
        deserializer.deserialize_bytes(Bytes)
    }
}

/// A JSON object with the fields of `T`. By itself a derived `T` also accepts an array of its values.
struct Object<T>(T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Fields<T>(PhantomData<T>);
        impl<'de, T: Deserialize<'de>> Visitor<'de> for Fields<T> {
            type Value = Object<T>;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an object")
            }

            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
                T::deserialize(MapAccessDeserializer::new(map)).map(Object)
            }
        }
        deserializer.deserialize_map(Fields(PhantomData))
    }
}

/// Reads an enum from a string. By itself a derived enum also accepts `{"name":null}`.
fn word<'de, D: Deserializer<'de>, T: Deserialize<'de>>(deserializer: D) -> Result<T, D::Error> {
    T::deserialize(String::deserialize(deserializer)?.into_deserializer())
}

/// Reads a field that may be absent, but not null.
fn not_null<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

/// Reads an object that may be absent, but not null.
fn object<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    Object::deserialize(deserializer).map(|Object(value)| Some(value))
}

//! Synthetic client events and the wire events that they become.
#![allow(clippy::field_reassign_with_default)]

use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use seira_wa::event::{Event, HistoryBatch, Message, Newsletter, PollVote, Reaction, Source};
use seira_wa::media::{FileKind, Lock, RemoteFile};
use seira_wa::normalize::{
    Account, Arrived, Expected, History, SealedVote, Unreadable, connection, expected, group,
    incoming_call, message, missed_call, newsletter, not_found, post, receipts, unavailable_notice,
};
use seira_wa::stdio::MAX_FRAME_BYTES;
use serde_json::{Value, json};
use whatsapp_rust::features::{
    GroupMetadata, GroupParticipant, NewsletterMessage, NewsletterMessageType, NewsletterMetadata,
    NewsletterReactionCount, NewsletterRole, NewsletterState, NewsletterVerification,
};
use whatsapp_rust::protobuf::Message as _;
use whatsapp_rust::types::call::{CallAction, IncomingCall, MissedCall, MissedReason};
use whatsapp_rust::types::events::{
    ClientOutdated, ConnectFailureReason, Connected, DecryptFailMode, Disconnected,
    Event as ClientEvent, InboundMessage, LazyHistorySync, LoggedOut, Receipt, TempBanReason,
    TemporaryBan, UnavailableType, UndecryptableMessage,
};
use whatsapp_rust::types::message::{EditAttribute, MessageCategory, MessageInfo, MsgMetaInfo, PollType, StanzaMessageType};
use whatsapp_rust::types::presence::ReceiptType;
use whatsapp_rust::wacore::iq::groups::{GroupEphemeralSettings, ParticipantType};
use whatsapp_rust::wacore::net::DisconnectReason;
use whatsapp_rust::wacore::poll::{compute_option_hash, encrypt_poll_vote_with_secret};
use whatsapp_rust::waproto::whatsapp as wa;
use whatsapp_rust::waproto::whatsapp::message::HistorySyncType;
use whatsapp_rust::waproto::whatsapp::message::peer_data_operation_request_response_message::PeerDataOperationResult;
use whatsapp_rust::waproto::whatsapp::message::peer_data_operation_request_response_message::peer_data_operation_result::PlaceholderMessageResendResponse;
use whatsapp_rust::waproto::whatsapp::message::protocol_message::Type;
use whatsapp_rust::waproto::whatsapp::web_message_info::StubType;
use whatsapp_rust::{Jid, Timestamp};

const ME: &str = "10000000001@s.whatsapp.net";
const MY_LID: &str = "20000000001@lid";
const ANN: &str = "10000000002@s.whatsapp.net";
const BEN: &str = "10000000003@s.whatsapp.net";
const TEAM: &str = "120363000000000001@g.us";
const NEWS: &str = "120363000000000002@newsletter";
const STATUS: &str = "status@broadcast";
const LIST: &str = "1700000000@broadcast";
const AT: i64 = 1_700_000_000;

fn jid(address: &str) -> Jid {
    address.parse().unwrap()
}

fn time(seconds: i64) -> Timestamp {
    Timestamp::from_secs(seconds).unwrap()
}

fn account() -> Account {
    Account {
        phone: jid("10000000001:7@s.whatsapp.net"),
        lid: Some(jid("20000000001:7@lid")),
        refer: Arc::new(|_| Some("handle".into())),
    }
}

fn info(chat: &str, sender: &str) -> MessageInfo {
    let mut info = MessageInfo::default();
    info.source.chat = jid(chat);
    info.source.sender = jid(sender);
    info.source.is_from_me = sender == ME;
    info.source.is_group = chat.ends_with("@g.us");
    info.id = "MSG1".into();
    info.timestamp = time(AT);
    info
}

fn arrived(info: MessageInfo, content: wa::Message) -> InboundMessage {
    InboundMessage::builder()
        .message(Arc::new(content))
        .info(Arc::new(info))
        .build()
}

fn chat_message(info: MessageInfo, content: wa::Message) -> Option<Message> {
    match message(&arrived(info, content), &account())? {
        Arrived::Message(message) => Some(message),
        _ => panic!("not a message"),
    }
}

/// What a direct message from Ann with this content becomes.
fn from_ann(content: wa::Message) -> Option<Value> {
    chat_message(info(ANN, ANN), content).map(|message| json!(message))
}

fn field(content: wa::Message, name: &str) -> Value {
    from_ann(content).unwrap()[name].clone()
}

fn content(fill: impl FnOnce(&mut wa::Message)) -> wa::Message {
    let mut content = wa::Message::default();
    fill(&mut content);
    content
}

fn words(text: &str) -> wa::Message {
    content(|message| message.conversation = Some(text.into()))
}

fn wrapped(inner: wa::Message) -> wa::message::FutureProofMessage {
    let mut wrapper = wa::message::FutureProofMessage::default();
    wrapper.message = Some(inner).into();
    wrapper
}

fn context(fill: impl FnOnce(&mut wa::ContextInfo)) -> wa::Message {
    let mut context = wa::ContextInfo::default();
    fill(&mut context);
    let mut text = wa::message::ExtendedTextMessage::default();
    text.text = Some("hi".into());
    text.context_info = Some(context).into();
    content(|message| message.extended_text_message = Some(text).into())
}

fn image() -> wa::message::ImageMessage {
    let mut image = wa::message::ImageMessage::default();
    image.mimetype = Some("image/jpeg".into());
    image.file_length = Some(2048);
    image.file_sha256 = Some(vec![0xAB; 32]);
    image.caption = Some("the garden".into());
    image.url = Some("https://example.invalid/file".into());
    image.direct_path = Some("/v/file".into());
    image.media_key = Some(vec![7; 32]);
    image.file_enc_sha256 = Some(vec![8; 32]);
    image
}

fn picture() -> wa::Message {
    content(|message| message.image_message = Some(image()).into())
}

fn key(id: &str, from_me: Option<bool>, participant: Option<&str>) -> wa::MessageKey {
    let mut key = wa::MessageKey::default();
    key.id = Some(id.into());
    key.from_me = from_me;
    key.participant = participant.map(Into::into);
    key
}

fn protocol(kind: Type, key: wa::MessageKey, edited: Option<wa::Message>) -> wa::Message {
    let mut protocol = wa::message::ProtocolMessage::default();
    protocol.r#type = Some(kind);
    protocol.key = Some(key).into();
    protocol.edited_message = edited.into();
    content(|message| message.protocol_message = Some(protocol).into())
}

fn poll() -> wa::Message {
    let mut poll = wa::message::PollCreationMessage::default();
    poll.name = Some("Lunch?".into());
    for name in ["Rice", "Noodles"] {
        let mut option = wa::message::poll_creation_message::Option::default();
        option.option_name = Some(name.into());
        poll.options.push(option);
    }
    content(|message| message.poll_creation_message_v3 = Some(poll).into())
}

#[test]
fn a_text_names_the_person_and_not_the_device() {
    let mut info = info(ANN, "10000000002:3@s.whatsapp.net");
    info.push_name = "Ann".into();
    assert_eq!(
        json!(chat_message(info, words("hi"))),
        json!({
            "chat": ANN, "id": "MSG1", "sender": ANN, "from_me": false,
            "at": 1_700_000_000_000_i64, "kind": "text", "text": "hi"
        })
    );
}

#[test]
fn a_message_of_the_number_keeps_its_chat() {
    let sent = content(|message| {
        let mut sent = wa::message::DeviceSentMessage::default();
        sent.message = Some(words("on my way")).into();
        message.device_sent_message = Some(sent).into();
    });
    let message = json!(chat_message(info(ANN, ME), sent));
    assert_eq!(message["chat"], ANN);
    assert_eq!(message["sender"], ME);
    assert_eq!(message["from_me"], true);
    assert_eq!(message["text"], "on my way");
    assert_eq!(message.get("chat_alt"), None);
}

#[test]
fn a_message_of_the_account_names_the_other_address_of_who_gets_it() {
    let ann_lid = "20000000002@lid";
    let told = |chat, sender| {
        let mut info = info(chat, sender);
        info.source.recipient_alt = Some(jid("10000000002:4@s.whatsapp.net"));
        info
    };
    let alt = |info| json!(chat_message(info, words("hi")))["chat_alt"].clone();
    assert_eq!(alt(told(ann_lid, ME)), ANN);
    // It would say something wrong about these.
    assert_eq!(alt(told(ann_lid, ann_lid)), Value::Null);
    assert_eq!(alt(told(TEAM, ME)), Value::Null);
}

#[test]
fn a_message_names_both_addresses_of_its_sender() {
    let alt = |info| json!(chat_message(info, words("hi")))["sender_alt"].clone();
    let mut from_ann = info(TEAM, "20000000002:4@lid");
    from_ann.source.sender_alt = Some(jid("10000000002:4@s.whatsapp.net"));
    assert_eq!(alt(from_ann), ANN);
    assert_eq!(alt(info(TEAM, ANN)), Value::Null);
    assert_eq!(alt(info(ANN, ME)), MY_LID);

    // An admin deletes a message of the number itself.
    let mut by_admin = info(TEAM, ANN);
    by_admin.source.sender_alt = Some(jid("20000000002@lid"));
    by_admin.edit = EditAttribute::AdminRevoke;
    let author = |author| protocol(Type::REVOKE, key("OLD1", None, Some(author)), None);
    let of_me = json!(chat_message(by_admin.clone(), author(MY_LID)));
    assert_eq!(of_me["sender_alt"], ME);
    // The other address of the admin says nothing about the author.
    let of_ben = json!(chat_message(by_admin, author(BEN)));
    assert_eq!(of_ben["sender"], BEN);
    assert_eq!(of_ben["sender_alt"], Value::Null);
}

#[test]
fn a_quote_mentions_and_an_expiry_are_kept() {
    let mut quoted = wa::ContextInfo::default();
    quoted.stanza_id = Some("OLD1".into());
    let content = context(|context| {
        *context = quoted;
        context.mentioned_jid = vec![
            BEN.into(),
            "not an address".into(),
            "20000000004:2@lid".into(),
        ];
    });
    let arrived = InboundMessage::builder()
        .message(Arc::new(content))
        .info(Arc::new(info(TEAM, ANN)))
        .ephemeral_expiration(86_400)
        .build();
    let Some(Arrived::Message(message)) = message(&arrived, &account()) else {
        panic!("no message");
    };
    let message = json!(message);
    assert_eq!(message["quoted"], "OLD1");
    assert_eq!(message["mentions"], json!([BEN, "20000000004@lid"]));
    assert_eq!(message["expires_at"], (AT + 86_400) * 1000);
}

#[test]
fn too_many_mentions_and_too_long_a_text_are_cut() {
    let crowd = context(|context| context.mentioned_jid = vec![BEN.into(); 300]);
    assert_eq!(field(crowd, "mentions").as_array().unwrap().len(), 256);

    // Each of these is two UTF-16 units, and the limit falls in the middle of one.
    let long = format!("a{}", "\u{1F600}".repeat(40_000));
    let text = field(words(&long), "text");
    assert_eq!(text.as_str().unwrap().encode_utf16().count(), 65_535);
}

#[test]
fn a_file_has_its_details_but_no_address_and_no_key() {
    let picture = from_ann(picture()).unwrap();
    assert_eq!(picture["kind"], "image");
    assert_eq!(picture["text"], "the garden");
    assert_eq!(
        picture["media"],
        json!({
            "mime": "image/jpeg", "size": 2048, "sha256": "ab".repeat(32), "ref": "handle"
        })
    );

    let mut file = wa::message::DocumentMessage::default();
    file.mimetype = Some("m".repeat(200));
    file.file_name = Some("n".repeat(300));
    file.file_length = Some(u64::MAX);
    file.file_sha256 = Some(vec![1; 5]);
    let file = content(|message| message.document_message = Some(file).into());
    let captioned = content(|message| {
        message.document_with_caption_message = Some(wrapped(file)).into();
    });
    let document = from_ann(captioned).unwrap();
    assert_eq!(document["kind"], "document");
    assert_eq!(
        document["media"],
        json!({ "mime": "m".repeat(127), "size": 1_000_000_000, "name": "n".repeat(255) })
    );
}

/// The files that a message from Ann with this content asks a handle for.
fn files(content: wa::Message) -> Vec<RemoteFile> {
    let files = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&files);
    let account = Account {
        refer: Arc::new(move |file| {
            seen.lock().unwrap().push(file.clone());
            None
        }),
        ..account()
    };
    let Some(Arrived::Message(message)) = message(&arrived(info(ANN, ANN), content), &account)
    else {
        panic!("not a message");
    };
    assert!(json!(message)["media"].get("ref").is_none());
    let files = files.lock().unwrap();
    files.clone()
}

#[test]
fn a_file_gets_a_handle_only_when_it_can_be_downloaded() {
    let whole = RemoteFile {
        kind: FileKind::Image,
        path: "/v/file".into(),
        size: 2048,
        sha256: [0xAB; 32],
        lock: Some(Lock {
            key: [7; 32],
            sha256: [8; 32],
        }),
    };
    let with = |change: fn(&mut wa::message::ImageMessage)| {
        let mut image = image();
        change(&mut image);
        files(content(|message| {
            message.image_message = Some(image).into()
        }))
    };
    assert!(with(|_| {}) == [whole.clone()]);
    // A channel post is not encrypted.
    let plain = with(|image| {
        image.media_key = None;
        image.file_enc_sha256 = None;
    });
    assert!(
        plain
            == [RemoteFile {
                lock: None,
                ..whole
            }]
    );
    let broken: [fn(&mut wa::message::ImageMessage); 5] = [
        |image| image.direct_path = None,
        |image| image.file_sha256 = None,
        |image| image.file_sha256 = Some(vec![1; 31]),
        |image| image.file_enc_sha256 = None,
        |image| image.media_key = Some(vec![1; 33]),
    ];
    for change in broken {
        assert!(with(change).is_empty());
    }
    for (_, once) in seen_once() {
        assert!(files(once).is_empty());
    }
}

#[test]
fn every_kind_of_the_contract_is_told_apart() {
    let audio = |ptt| {
        let mut audio = wa::message::AudioMessage::default();
        audio.ptt = ptt;
        content(|message| message.audio_message = Some(audio).into())
    };
    let mut place = wa::message::LocationMessage::default();
    place.name = Some("Park".into());
    place.degrees_latitude = Some(1.5);
    place.degrees_longitude = Some(-2.25);
    let mut live = wa::message::LiveLocationMessage::default();
    live.degrees_latitude = Some(1.5);
    live.degrees_longitude = Some(-2.25);
    let mut card = wa::message::ContactMessage::default();
    card.display_name = Some("Ben".into());
    card.vcard = Some("BEGIN:VCARD".into());
    let mut cards = wa::message::ContactsArrayMessage::default();
    cards.contacts = vec![card.clone(), card.clone()];

    for (message, kind, text) in [
        (
            content(|m| m.video_message = Some(Default::default()).into()),
            "video",
            None,
        ),
        (
            content(|m| m.ptv_message = Some(Default::default()).into()),
            "video",
            None,
        ),
        (audio(None), "audio", None),
        (audio(Some(true)), "voice", None),
        (
            content(|m| m.sticker_message = Some(Default::default()).into()),
            "sticker",
            None,
        ),
        (
            content(|m| m.location_message = Some(place).into()),
            "location",
            Some("Park\n1.5, -2.25"),
        ),
        (
            content(|m| m.live_location_message = Some(live).into()),
            "location",
            Some("1.5, -2.25"),
        ),
        (
            content(|m| m.contact_message = Some(card).into()),
            "contact",
            Some("Ben"),
        ),
        (
            content(|m| m.contacts_array_message = Some(cards).into()),
            "contact",
            Some("Ben\nBen"),
        ),
        (poll(), "poll", Some("Lunch?\nRice\nNoodles")),
        (
            content(|m| m.call = Some(Default::default()).into()),
            "call",
            None,
        ),
        (
            content(|m| m.list_message = Some(Default::default()).into()),
            "unsupported",
            None,
        ),
    ] {
        let message = from_ann(message).unwrap();
        assert_eq!(message["kind"], kind);
        assert_eq!(message.get("text").and_then(Value::as_str), text, "{kind}");
    }
}

type Wrap = fn(wa::Message) -> wa::Message;

/// Every field of a message that is a `FutureProofMessage`, and the copy of a message that another
/// device of the account sent.
fn wrappers() -> Vec<(&'static str, Wrap)> {
    macro_rules! wrappers {
        ($($wrapper:ident)*) => {
            vec![
                ("device_sent_message", |inner| {
                    let mut sent = wa::message::DeviceSentMessage::default();
                    sent.message = Some(inner).into();
                    content(|message| message.device_sent_message = Some(sent).into())
                }),
                $((stringify!($wrapper), |inner| {
                    content(|message| message.$wrapper = Some(wrapped(inner)).into())
                })),*
            ]
        };
    }
    wrappers!(
        ephemeral_message view_once_message view_once_message_v2 view_once_message_v2_extension
        document_with_caption_message group_mentioned_message bot_invoke_message
        associated_child_message poll_creation_option_image_message event_cover_image
        group_status_message group_status_message_v2 group_status_mention_message status_add_yours
        status_mention_message question_message question_reply_message spoiler_message
        lottie_sticker_message audio_sticker_message limit_sharing_message
        newsletter_admin_profile_message newsletter_admin_profile_message_v2
        poll_creation_message_v4 bot_forwarded_message edited_message
        bot_task_message newsletter_admin_profile_status_message
        bot_platform_registration_success_message newsletter_scheduled_message acp2_setting_message
        bot_group_participant_message
    )
}

/// The wrappers that the client does not open either, so what they hold stays unknown.
const CLOSED: [&str; 6] = [
    "bot_task_message",
    "newsletter_admin_profile_status_message",
    "bot_platform_registration_success_message",
    "newsletter_scheduled_message",
    "acp2_setting_message",
    "bot_group_participant_message",
];

/// View-once in each way that a sender can say it.
fn seen_once() -> Vec<(&'static str, wa::Message)> {
    macro_rules! marked {
        ($kind:literal, $field:ident, $file:ident, $caption:ident) => {{
            let mut file = wa::message::$file::default();
            file.view_once = Some(true);
            file.$caption = Some("SECRET".into());
            ($kind, content(|message| message.$field = Some(file).into()))
        }};
    }
    let mut secret = image();
    secret.caption = Some("SECRET".into());
    let secret = content(|message| message.image_message = Some(secret).into());
    let mut once: Vec<_> = wrappers()
        .into_iter()
        .filter(|(name, _)| name.starts_with("view_once"))
        .map(|(_, wrap)| ("image", wrap(secret.clone())))
        .collect();
    assert_eq!(once.len(), 3);
    once.extend([
        marked!("image", image_message, ImageMessage, caption),
        marked!("video", video_message, VideoMessage, caption),
        marked!("video", ptv_message, VideoMessage, caption),
        marked!("audio", audio_message, AudioMessage, mimetype),
        marked!("text", extended_text_message, ExtendedTextMessage, text),
    ]);
    once
}

fn change_of(id: &str, edited: wa::Message) -> wa::Message {
    protocol(Type::MESSAGE_EDIT, key(id, Some(true), None), Some(edited))
}

#[test]
fn a_view_once_message_is_only_a_notice_in_every_wrapper() {
    let bare = |id: &str, kind: &str| {
        json!({
            "chat": ANN, "id": id, "sender": ANN, "from_me": false, "at": AT * 1000, "kind": kind
        })
    };
    for (kind, once) in seen_once() {
        assert_eq!(from_ann(once.clone()).unwrap(), bare("MSG1", kind));
        assert_eq!(from_ann(change_of("OLD1", once.clone())), None);

        for (outer, wrap) in wrappers() {
            let kind = if CLOSED.contains(&outer) {
                "unsupported"
            } else {
                kind
            };
            let deep = content(|message| {
                message.ephemeral_message = Some(wrapped(wrap(once.clone()))).into();
            });
            let past = part(
                HistorySyncType::RECENT,
                1,
                vec![past(ANN, vec![stored("MSG1", None, wrap(once.clone()))])],
            );
            let past = &batches(&past)[0].messages;
            if outer.starts_with("group_status_message") {
                assert_eq!(from_ann(wrap(once.clone())), None);
                assert!(past.is_empty());
            } else {
                assert_eq!(from_ann(wrap(once.clone())).unwrap(), bare("MSG1", kind));
                assert_eq!(from_ann(deep).unwrap(), bare("MSG1", kind), "{outer}");
                assert_eq!(json!(past), json!([bare("MSG1", kind)]), "{outer}");
            }
            // An edit never brings the content back.
            let edit = json!(from_ann(change_of("OLD1", wrap(once.clone()))));
            assert!(!edit.to_string().contains("SECRET"), "{outer}");
            assert!(edit.is_null(), "{outer}");
        }
    }
    for (name, wrap) in wrappers() {
        if name.starts_with("view_once") {
            assert_eq!(from_ann(wrap(change_of("OLD1", picture()))), None);
            let empty = from_ann(wrap(wa::Message::default())).unwrap();
            assert_eq!(empty, bare("MSG1", "unsupported"));
        }
    }
}

#[test]
fn a_wrapper_does_not_hide_an_ordinary_message() {
    for (name, wrap) in wrappers() {
        let message = from_ann(wrap(picture()));
        if name.starts_with("group_status_message") {
            assert_eq!(message, None);
            continue;
        }
        let message = message.unwrap();
        let shown = !CLOSED.contains(&name) && !name.starts_with("view_once");
        assert_eq!(message.get("text").is_some(), shown, "{name}");
        assert_eq!(message.get("media").is_some(), shown, "{name}");
    }
}

#[test]
fn a_notice_replaces_a_message_that_a_linked_device_never_gets() {
    let notice = |info, unavailable, kind| {
        let notice = UndecryptableMessage::builder()
            .info(Arc::new(info))
            .is_unavailable(unavailable)
            .unavailable_type(kind)
            .decrypt_fail_mode(DecryptFailMode::Show)
            .build();
        unavailable_notice(&notice).map(|message| json!(message))
    };
    let bare = json!({
        "chat": ANN, "id": "MSG1", "sender": ANN, "from_me": false, "at": AT * 1000,
        "kind": "unsupported"
    });
    for kind in [
        UnavailableType::ViewOnce,
        UnavailableType::Hosted,
        UnavailableType::Bot,
    ] {
        assert_eq!(notice(info(ANN, ANN), true, kind), Some(bare.clone()));
        assert_eq!(notice(info(ANN, ANN), false, kind), None);
        assert_eq!(notice(info(LIST, ANN), true, kind), Some(bare.clone()));
        for status in statuses() {
            assert_eq!(notice(status, true, kind), None);
        }
    }
    // The phone can still send this one.
    assert_eq!(notice(info(ANN, ANN), true, UnavailableType::Unknown), None);
}

#[test]
fn a_message_that_could_not_be_read_is_expected_only_while_somebody_sends_it() {
    let expected = |info: MessageInfo, unavailable, kind, mode, now| {
        let notice = UndecryptableMessage::builder()
            .info(Arc::new(info))
            .is_unavailable(unavailable)
            .unavailable_type(kind)
            .decrypt_fail_mode(mode)
            .build();
        expected(&notice, Timestamp::from_secs(now).unwrap())
    };
    let (show, unknown) = (DecryptFailMode::Show, UnavailableType::Unknown);
    let last = AT + 14 * 24 * 60 * 60;
    for (unavailable, now, result) in [
        (true, last, Expected::Message),
        (true, last + 1, Expected::Nothing),
        // The client asks the sender for it, whatever its age.
        (false, last + 1, Expected::Message),
    ] {
        let found = expected(info(TEAM, ANN), unavailable, unknown, show, now);
        assert_eq!(found, Some(result));
    }
    let once = expected(info(ANN, ANN), true, UnavailableType::ViewOnce, show, AT);
    assert_eq!(once, Some(Expected::Nothing));

    let hidden = expected(info(ANN, ANN), false, unknown, DecryptFailMode::Hide, AT);
    assert_eq!(hidden, None);
    let changed = |change: fn(&mut MessageInfo)| {
        let mut info = info(ANN, ANN);
        change(&mut info);
        info
    };
    let others = [
        changed(|info| info.r#type = Some(StanzaMessageType::Reaction)),
        changed(|info| info.edit = EditAttribute::SenderRevoke),
        changed(|info| info.category = MessageCategory::Peer),
        changed(|info| {
            let meta = info.meta_info.get_or_insert_default();
            meta.poll_type = Some(PollType::Vote);
        }),
    ];
    for info in statuses().into_iter().chain(others) {
        assert_eq!(expected(info, true, unknown, show, last + 1), None);
    }
}

#[test]
fn only_the_phone_can_say_that_it_does_not_have_a_message() {
    let answer = |message: Option<wa::Message>| {
        let mut found = wa::WebMessageInfo::default();
        found.key = key("OLD1", Some(false), None).into();
        found.message = message.into();
        let mut resend = PlaceholderMessageResendResponse::default();
        resend.web_message_info_bytes = Some(found.encode_to_vec());
        let mut result = PeerDataOperationResult::default();
        result.placeholder_message_resend_response = Some(resend).into();
        let mut response = wa::message::PeerDataOperationRequestResponseMessage::default();
        response.peer_data_operation_result = vec![result];
        content(|message| {
            let mut protocol = wa::message::ProtocolMessage::default();
            protocol.peer_data_operation_request_response_message = Some(response).into();
            message.protocol_message = Some(protocol).into();
        })
    };
    let from = |from_me, sender: &str, message| {
        let mut info = info(ANN, sender);
        info.source.is_from_me = from_me;
        not_found(&arrived(info, message))
    };
    assert_eq!(from(true, ME, answer(None)), ["OLD1"]);
    assert!(from(true, ME, answer(Some(words("hi")))).is_empty());
    assert!(from(true, ME, words("hi")).is_empty());
    assert!(from(false, ANN, answer(None)).is_empty());
    assert!(from(true, "10000000001:2@s.whatsapp.net", answer(None)).is_empty());
}

#[test]
fn an_edit_changes_only_a_message_of_its_sender() {
    let edit = protocol(
        Type::MESSAGE_EDIT,
        key("OLD1", Some(true), Some(BEN)),
        Some(words("new")),
    );
    let wrapped = content(|message| message.edited_message = Some(wrapped(edit.clone())).into());
    for edit in [edit, wrapped] {
        let message = json!(chat_message(info(TEAM, ANN), edit));
        assert_eq!(message["id"], "OLD1");
        assert_eq!(message["sender"], ANN);
        assert_eq!(message["text"], "new");
        assert_eq!(message["change"], "edit");
    }
}

#[test]
fn a_person_deletes_only_their_own_message() {
    let delete = |key| protocol(Type::REVOKE, key, None);
    let own = from_ann(delete(key("OLD1", Some(true), None))).unwrap();
    assert_eq!(
        own,
        json!({
            "chat": ANN, "id": "OLD1", "sender": ANN, "from_me": false,
            "at": AT * 1000, "kind": "unsupported", "change": "delete"
        })
    );
    for not_own in [Some(false), None] {
        assert_eq!(from_ann(delete(key("OLD1", not_own, None))), None);
    }
    // Whoever the key names, the sender is the one of the envelope.
    let named = delete(key("OLD1", Some(true), Some(BEN)));
    let named = chat_message(info(TEAM, ANN), named).unwrap();
    assert_eq!(named.sender.as_str(), ANN);

    // The admin of a group. The mark is on the envelope and not in the content.
    let by_admin = |chat, author| {
        let mut info = info(chat, ANN);
        info.edit = EditAttribute::AdminRevoke;
        let message = chat_message(info, delete(key("OLD1", Some(false), author)));
        message.map(|message| json!([message.sender, message.from_me]))
    };
    assert_eq!(by_admin(TEAM, Some(BEN)), Some(json!([BEN, false])));
    assert_eq!(by_admin(TEAM, Some(MY_LID)), Some(json!([MY_LID, true])));
    assert_eq!(by_admin(TEAM, None), None);
    assert_eq!(by_admin(ANN, Some(ME)), None);
    let member = chat_message(info(TEAM, ANN), delete(key("OLD1", Some(false), Some(BEN))));
    assert!(member.is_none());
}

#[test]
fn a_message_of_an_unknown_type_about_another_one_deletes_nothing() {
    // `ProtocolMessage { key: { id: "OLD1", from_me: true }, type: 999 }` in a message. The client
    // gives it no type, as if the sender had left the type out.
    let bytes = [
        0x62, 13, 0x0A, 8, 0x10, 1, 0x1A, 4, b'O', b'L', b'D', b'1', 0x10, 0xE7, 0x07,
    ];
    let newer = wa::Message::decode_from_slice(&bytes).unwrap();
    let protocol = newer.protocol_message.as_option().unwrap();
    assert_eq!(protocol.r#type, None);
    let key = protocol.key.as_option().unwrap();
    assert_eq!((key.id.as_deref(), key.from_me), (Some("OLD1"), Some(true)));
    assert_eq!(from_ann(newer), None);
}

/// The ways in which the envelope of a message says that it is a status update.
fn statuses() -> [MessageInfo; 3] {
    let mut stanza = info(ANN, ANN);
    stanza.is_status_stanza = true;
    let mut meta = MsgMetaInfo::default();
    meta.is_group_status = true;
    let mut in_group = info(TEAM, ANN);
    in_group.meta_info = Some(Box::new(meta));
    [info(STATUS, ANN), stanza, in_group]
}

#[test]
fn status_updates_are_ignored() {
    for status in statuses() {
        assert!(chat_message(status, words("hi")).is_none());
    }
    let posted = content(|message| {
        message.group_status_message_v2 = Some(wrapped(words("hi"))).into();
    });
    let older = content(|message| {
        message.group_status_message = Some(wrapped(words("hi"))).into();
    });
    let marked = context(|context| context.is_group_status = Some(true));
    for status in [posted, older, marked] {
        for (name, wrap) in wrappers() {
            if !CLOSED.contains(&name) {
                let message = chat_message(info(TEAM, ANN), wrap(status.clone()));
                assert!(message.is_none(), "{name}");
            }
        }
        assert_eq!(from_ann(change_of("OLD1", status.clone())), None);
        assert!(chat_message(info(TEAM, ANN), status).is_none());
    }
}

#[test]
fn a_message_to_a_broadcast_list_is_in_the_chat_with_its_sender() {
    let message = json!(chat_message(info(LIST, ANN), words("hi")));
    assert_eq!(
        json!([message["chat"], message["sender"]]),
        json!([ANN, ANN])
    );
    // A list of the account itself is many chats and not one.
    assert!(chat_message(info(LIST, ME), words("hi")).is_none());
    let list = part(
        HistorySyncType::RECENT,
        1,
        vec![past(LIST, vec![stored("H1", Some(ME), words("hi"))])],
    );
    assert!(batches(&list)[0].messages.is_empty());
}

#[test]
fn signals_and_changes_without_a_place_in_the_contract_give_nothing() {
    let key_share = || Some(wa::message::SenderKeyDistributionMessage::default()).into();
    for signal in [
        content(|message| message.sender_key_distribution_message = key_share()),
        content(|message| {
            message.fast_ratchet_key_sender_key_distribution_message = key_share();
        }),
        // Facts about a message are not a message.
        content(|message| {
            message.sender_key_distribution_message = key_share();
            message.message_context_info = Some(facts()).into();
        }),
        // The client could not open it.
        content(|message| message.enc_reaction_message = Some(Default::default()).into()),
        content(|message| message.poll_update_message = Some(Default::default()).into()),
        content(|message| message.secret_encrypted_message = Some(Default::default()).into()),
        protocol(Type::EPHEMERAL_SETTING, key("OLD1", None, None), None),
    ] {
        assert_eq!(from_ann(signal), None);
    }
    // The first message in a group carries a key next to its text.
    let mut first = words("hi");
    first.sender_key_distribution_message = key_share();
    assert_eq!(field(first, "text"), "hi");
}

fn facts() -> wa::MessageContextInfo {
    let mut facts = wa::MessageContextInfo::default();
    facts.message_secret = Some(vec![7; 32]);
    facts
}

#[test]
fn a_live_message_of_an_unknown_kind_is_not_lost() {
    // Field 9999, which no version of the client has yet.
    let newer = wa::Message::decode_from_slice(&[0xFA, 0xF0, 0x04, 0x02, 0x0A, 0x00]).unwrap();
    assert_eq!(newer.encoded_len(), 0);
    let mut with_facts = newer.clone();
    with_facts.message_context_info = Some(facts()).into();
    for message in [newer.clone(), with_facts] {
        assert_eq!(field(message, "kind"), "unsupported");
    }
    // It has nothing to replace the text of another message with.
    assert_eq!(from_ann(change_of("OLD1", newer.clone())), None);
    // The phone also keeps empty lines, such as one that says who joined.
    let past = part(
        HistorySyncType::RECENT,
        1,
        vec![past(ANN, vec![stored("H1", None, newer)])],
    );
    assert!(batches(&past)[0].messages.is_empty());
}

#[test]
fn empty_text_does_not_hide_other_content() {
    let mut message = picture();
    message.conversation = Some(String::new());
    let message = from_ann(message).unwrap();
    assert_eq!(message["kind"], "image");
    assert_eq!(message["text"], "the garden");
    let empty = from_ann(words("")).unwrap();
    assert_eq!(empty["kind"], "text");
    assert!(empty.get("text").is_none());
}

#[test]
fn an_expiry_needs_a_duration_and_a_delete_has_none() {
    let after = |seconds, content| {
        let message = InboundMessage::builder()
            .message(Arc::new(content))
            .info(Arc::new(info(ANN, ANN)))
            .ephemeral_expiration(seconds)
            .build();
        let Some(Arrived::Message(message)) = message_of(&message) else {
            panic!("no message");
        };
        message.expires_at
    };
    assert_eq!(after(60, words("hi")), Some((AT + 60) * 1000));
    assert_eq!(after(0, words("hi")), None);
    let delete = protocol(Type::REVOKE, key("OLD1", Some(true), None), None);
    assert_eq!(after(60, delete), None);
}

fn message_of(arrived: &InboundMessage) -> Option<Arrived> {
    message(arrived, &account())
}

#[test]
fn a_comment_answers_the_message_that_the_client_names() {
    let answer = |content| {
        let message = InboundMessage::builder()
            .message(Arc::new(content))
            .info(Arc::new(info(TEAM, ANN)))
            .comment_target(Box::new(key("PARENT", None, None)))
            .build();
        let Some(Arrived::Message(message)) = message_of(&message) else {
            panic!("no message");
        };
        json!(message)["quoted"].clone()
    };
    assert_eq!(answer(words("hi")), "PARENT");
    let quoting = context(|context| context.stanza_id = Some("QUOTED".into()));
    assert_eq!(answer(quoting), "QUOTED");
}

#[test]
fn an_id_that_the_contract_refuses_gives_nothing() {
    let mut odd = info(ANN, ANN);
    odd.id = "has a space".into();
    assert!(chat_message(odd, words("hi")).is_none());
}

#[test]
fn a_channel_post_is_not_a_chat_message() {
    let mut info = info(NEWS, NEWS);
    info.id = "".into();
    info.newsletter_server_id = Some(42);
    let Some(Arrived::Post(post)) = message(&arrived(info, words("news")), &account()) else {
        panic!("no post");
    };
    let post = json!(post);
    assert_eq!(post["chat"], NEWS);
    assert_eq!(post["post"]["id"], "42");
    assert_eq!(post["post"]["sender"], NEWS);
}

/// A post whose envelope says that it changes the post with the same id.
fn channel_change(edit: EditAttribute, content: wa::Message) -> Option<Newsletter> {
    let mut info = info(NEWS, NEWS);
    info.edit = edit;
    match message(&arrived(info, content), &account())? {
        Arrived::Post(post) => Some(post),
        _ => panic!("not a post"),
    }
}

const SECRET: [u8; 32] = [7; 32];

fn reaction_to(key: wa::MessageKey, emoji: &str, sent: i64) -> wa::Message {
    let mut reaction = wa::message::ReactionMessage::default();
    reaction.key = Some(key).into();
    reaction.text = Some(emoji.into());
    reaction.sender_timestamp_ms = Some(sent);
    content(|message| message.reaction_message = Some(reaction).into())
}

fn reaction(info: MessageInfo, content: wa::Message) -> Option<Reaction> {
    match message(&arrived(info, content), &account())? {
        Arrived::Reaction(reaction) => Some(reaction),
        _ => panic!("not a reaction"),
    }
}

/// A vote that `voter` closed for the poll of `creator`.
fn vote_for(key: wa::MessageKey, options: &[Vec<u8>], creator: &str, voter: &str) -> wa::Message {
    let poll = key.id.clone().unwrap();
    let (payload, iv) =
        encrypt_poll_vote_with_secret(options, &SECRET, &poll, creator, voter).unwrap();
    let mut vote = wa::message::PollEncValue::default();
    vote.enc_payload = Some(payload);
    vote.enc_iv = Some(iv.to_vec());
    let mut update = wa::message::PollUpdateMessage::default();
    update.poll_creation_message_key = Some(key).into();
    update.vote = Some(vote).into();
    update.sender_timestamp_ms = Some(AT * 1000 + 250);
    content(|message| message.poll_update_message = Some(update).into())
}

fn sealed(info: MessageInfo, content: wa::Message) -> Option<SealedVote> {
    match message(&arrived(info, content), &account())? {
        Arrived::Vote(vote) => Some(vote),
        _ => panic!("not a vote"),
    }
}

fn opened(info: MessageInfo, content: wa::Message) -> Option<PollVote> {
    sealed(info, content)?.open(&SECRET, None)
}

fn chosen(names: &[&str]) -> Vec<Vec<u8>> {
    let options = names.iter();
    options
        .map(|name| compute_option_hash(name).to_vec())
        .collect()
}

#[test]
fn a_reaction_is_from_the_sender_and_in_the_chat_of_the_envelope() {
    // The key claims another chat and another person.
    let mut claim = key("OLD1", Some(true), Some(BEN));
    claim.remote_jid = Some(ANN.into());
    let from = info(TEAM, "10000000002:3@s.whatsapp.net");
    assert_eq!(
        json!(reaction(
            from,
            reaction_to(claim, "\u{1F44D}", AT * 1000 + 250)
        )),
        json!({
            "chat": TEAM, "message": "OLD1", "sender": ANN, "emoji": "\u{1F44D}", "at": AT * 1000 + 250
        })
    );
}

#[test]
fn a_reaction_and_a_vote_have_the_other_address_of_the_person() {
    let lid = "20000000002@lid";
    let mut from_ann = info(TEAM, ANN);
    from_ann.source.sender_alt = Some(jid("20000000002:3@lid"));
    for (from, other) in [(from_ann, lid), (info(TEAM, MY_LID), ME)] {
        let content = reaction_to(key("OLD1", None, None), "x", 1);
        let reaction = json!(reaction(from.clone(), content));
        assert_eq!(reaction["sender_alt"], other);
        let voter = from.source.sender.to_string();
        let content = vote_for(key("POLL1", None, Some(BEN)), &[], BEN, &voter);
        assert_eq!(json!(opened(from, content))["voter_alt"], other);
    }
}

#[test]
fn a_reaction_that_is_taken_back_has_no_emoji() {
    let gone = reaction_to(key("OLD1", None, None), "", AT * 1000);
    let json = json!(reaction(info(ANN, ANN), gone));
    assert_eq!(json["emoji"], Value::Null);
    assert!(json.as_object().unwrap().contains_key("emoji"));
}

#[test]
fn a_reaction_of_the_number_from_another_device_is_kept() {
    let sent = content(|message| {
        let mut sent = wa::message::DeviceSentMessage::default();
        let inner = reaction_to(key("OLD1", Some(false), None), "\u{1F389}", AT * 1000);
        sent.message = Some(inner).into();
        message.device_sent_message = Some(sent).into();
    });
    let reaction = reaction(info(ANN, ME), sent).unwrap();
    assert_eq!(
        (reaction.chat.as_str(), reaction.sender.as_str()),
        (ANN, ME)
    );
}

#[test]
fn a_clock_that_is_wrong_cannot_hide_a_later_change() {
    let at = |second, sent| {
        let mut info = info(ANN, ANN);
        info.timestamp = time(second);
        let content = reaction_to(key("OLD1", None, None), "x", sent);
        reaction(info, content).unwrap().at
    };
    assert_eq!(at(AT, AT * 1000 + 250), AT * 1000 + 250);
    for ahead in [AT * 1000 + 60_000, i64::MAX] {
        assert_eq!(at(AT, ahead), AT * 1000 + 999);
    }
    for behind in [AT * 1000 - 300_000, 0, i64::MIN] {
        assert_eq!(at(AT, behind), AT * 1000);
    }
    // The second device is five minutes behind.
    assert!(at(AT, AT * 1000 + 250) < at(AT + 60, (AT - 240) * 1000));
}

#[test]
fn a_reaction_or_a_vote_does_not_hide_other_content() {
    let with = |mut message: wa::Message| {
        message.reaction_message = Some(Default::default()).into();
        let first = from_ann(message.clone()).unwrap();
        message.reaction_message = None.into();
        message.poll_update_message = Some(Default::default()).into();
        assert_eq!(from_ann(message).unwrap(), first);
        first
    };
    assert_eq!(with(words("hi"))["text"], "hi");
    assert_eq!(with(picture())["kind"], "image");
    let delete = protocol(Type::REVOKE, key("OLD1", Some(true), None), None);
    assert_eq!(with(delete)["change"], "delete");
}

#[test]
fn a_reaction_outside_the_contract_gives_nothing() {
    let on = |id: &str, emoji: &str| {
        let content = reaction_to(key(id, None, None), emoji, 1);
        reaction(info(ANN, ANN), content)
    };
    assert!(on("OLD1", &"x".repeat(32)).is_some());
    assert!(on("OLD1", &"x".repeat(33)).is_none());
    assert!(on("OLD1", &"\u{1F600}".repeat(17)).is_none());
    assert!(on("not an id", "x").is_none());
    let nothing = content(|message| message.reaction_message = Some(Default::default()).into());
    assert!(reaction(info(ANN, ANN), nothing).is_none());
}

#[test]
fn a_reaction_to_a_status_or_in_a_channel_gives_nothing() {
    let content = || reaction_to(key("OLD1", None, None), "x", 1);
    for status in statuses() {
        assert!(reaction(status, content()).is_none());
    }
    let in_group = self::content(|message| {
        message.group_status_message = Some(wrapped(content())).into();
    });
    assert!(reaction(info(TEAM, ANN), in_group).is_none());
    assert!(message(&arrived(info(NEWS, NEWS), content()), &account()).is_none());
}

#[test]
fn a_vote_opens_with_the_secret_of_its_poll() {
    let options = chosen(&["Rice", "Noodles", "Rice"]);
    let content = vote_for(key("POLL1", Some(false), Some(BEN)), &options, BEN, ANN);
    let vote = sealed(info(TEAM, ANN), content).unwrap();
    assert_eq!(vote.poll().as_str(), "POLL1");
    assert_eq!(vote.creators(), [jid(BEN)]);
    let mut names = ["Rice", "Noodles"].map(|name| {
        let hash = compute_option_hash(name);
        hash.iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    });
    names.sort();
    assert_eq!(
        json!(vote.open(&SECRET, None)),
        json!({
            "chat": TEAM, "poll": "POLL1", "voter": ANN, "options": names, "at": AT * 1000 + 250
        })
    );
}

#[test]
fn a_vote_that_is_taken_back_has_no_options() {
    let content = vote_for(key("POLL1", Some(false), None), &[], ME, ANN);
    assert!(opened(info(ANN, ANN), content).unwrap().options.is_empty());
}

#[test]
fn a_vote_that_does_not_open_gives_nothing() {
    let poll = || key("POLL1", Some(false), Some(BEN));
    let vote = |voter: &str| {
        let content = vote_for(poll(), &chosen(&["Rice"]), BEN, voter);
        sealed(info(TEAM, ANN), content).unwrap()
    };
    assert!(vote(ANN).open(&SECRET, None).is_some());
    assert!(vote(ANN).open(&[8; 32], None).is_none());
    assert!(vote(ANN).open(&[7; 16], None).is_none());
    // A vote of one person, sent again by another one.
    assert!(vote(BEN).open(&SECRET, None).is_none());

    let mut damaged = vote_for(poll(), &chosen(&["Rice"]), BEN, ANN);
    let update = damaged.poll_update_message.as_option_mut().unwrap();
    update.vote.as_option_mut().unwrap().enc_iv = Some(vec![0; 3]);
    assert!(opened(info(TEAM, ANN), damaged).is_none());
}

#[test]
fn a_vote_outside_the_contract_gives_nothing() {
    let vote = |options: &[Vec<u8>]| {
        let content = vote_for(key("POLL1", Some(false), None), options, ME, ANN);
        opened(info(ANN, ANN), content)
    };
    let many: Vec<_> = (0..13_u8).map(|option| vec![option; 32]).collect();
    assert_eq!(vote(&many[..12]).unwrap().options.len(), 12);
    assert!(vote(&many).is_none());
    assert!(vote(&[vec![1; 31]]).is_none());

    // The creator of a poll in a group must have a name.
    let nameless = vote_for(key("POLL1", Some(false), None), &[], BEN, ANN);
    assert!(sealed(info(TEAM, ANN), nameless).is_none());
    // A new option of a poll is not a vote.
    let mut option = vote_for(key("POLL1", Some(false), None), &[], ME, ANN);
    let update = option.poll_update_message.as_option_mut().unwrap();
    update.vote = None.into();
    assert!(sealed(info(ANN, ANN), option).is_none());
}

#[test]
fn a_vote_finds_the_creator_and_the_address_that_closed_it() {
    let rice = &chosen(&["Rice"]);
    let ann_lid = "20000000002@lid";
    let opens = |info: MessageInfo, content: wa::Message| opened(info, content).is_some();

    // The key is written by the voter: here the voter made the poll.
    let own = || key("POLL1", Some(true), None);
    assert!(opens(info(ANN, ANN), vote_for(own(), rice, ANN, ANN)));
    assert!(opens(info(ANN, ME), vote_for(own(), rice, ME, ME)));
    // The other person of the chat made it.
    let other = || key("POLL1", Some(false), None);
    assert!(opens(info(ANN, ME), vote_for(other(), rice, ANN, ME)));
    assert!(opens(info(ANN, ANN), vote_for(other(), rice, MY_LID, ANN)));
    let mut to = info(ANN, ME);
    to.source.recipient_alt = Some(jid(ann_lid));
    assert!(opens(to, vote_for(other(), rice, ann_lid, ME)));
    // The account voted on another device, under its other address.
    assert!(opens(info(ANN, ME), vote_for(other(), rice, ANN, MY_LID)));
    // The account has two addresses in a group, and the client may know two of the voter.
    let mine = key("POLL1", Some(false), Some(ME));
    let mut from = info(TEAM, ANN);
    from.source.sender_alt = Some(jid(ann_lid));
    assert!(opens(from, vote_for(mine, rice, MY_LID, ann_lid)));

    let bens = key("POLL1", Some(false), Some(BEN));
    let ben_lid = "20000000003@lid";
    let vote = sealed(info(TEAM, ANN), vote_for(bens, rice, ben_lid, ANN)).unwrap();
    assert!(vote.open(&SECRET, None).is_none());
    assert!(vote.open(&SECRET, Some(&jid(ben_lid))).is_some());
}

#[test]
fn a_channel_edits_and_deletes_a_post_in_the_envelope() {
    let mut new = json!(channel_change(EditAttribute::AdminEdit, words("fixed")));
    assert_eq!(
        new["post"].take(),
        json!({
            "chat": NEWS, "id": "MSG1", "sender": NEWS, "from_me": false, "at": AT * 1000,
            "kind": "text", "text": "fixed", "change": "edit"
        })
    );
    let mut gone = json!(channel_change(
        EditAttribute::AdminRevoke,
        wa::Message::default()
    ));
    assert_eq!(
        gone["post"].take(),
        json!({
            "chat": NEWS, "id": "MSG1", "sender": NEWS, "from_me": false, "at": AT * 1000,
            "kind": "unsupported", "change": "delete"
        })
    );
    for (_, once) in seen_once() {
        assert!(channel_change(EditAttribute::AdminEdit, once).is_none());
    }
    // The same mark in a group is about the message that the content names.
    let mut in_group = info(TEAM, ANN);
    in_group.edit = EditAttribute::AdminEdit;
    let message = json!(chat_message(in_group, words("hi")));
    assert_eq!(message["text"], "hi");
    assert!(message.get("change").is_none());
}

fn posted(edit: EditAttribute, content: Option<wa::Message>) -> NewsletterMessage {
    let count = |code: &str, count| {
        NewsletterReactionCount::builder()
            .code(code.into())
            .count(count)
            .build()
    };
    NewsletterMessage::builder()
        .server_id(42)
        .timestamp(AT as u64 + 60)
        .original_timestamp(AT as u64)
        .message_type(NewsletterMessageType::Text)
        .edit(edit)
        .is_sender(false)
        .is_wamo_sub(false)
        .maybe_message(content)
        .reactions(vec![
            count("\u{1F44D}", 7),
            count("", 1),
            count(&"x".repeat(33), 1),
        ])
        .build()
}

#[test]
fn a_post_that_is_read_again_has_its_reactions() {
    let read = |edit, content| post(&jid(NEWS), &posted(edit, content), &account());
    let new = read(EditAttribute::Empty, Some(words("news")));
    assert_eq!(
        json!(new),
        json!({
            "chat": NEWS,
            "post": {
                "chat": NEWS, "id": "42", "sender": NEWS, "from_me": false, "at": AT * 1000,
                "kind": "text", "text": "news"
            },
            "reactions": [{ "emoji": "\u{1F44D}", "count": 7 }]
        })
    );
    let change = |edit, content| json!(read(edit, content))["post"]["change"].clone();
    assert_eq!(change(EditAttribute::AdminEdit, Some(words("new"))), "edit");
    assert_eq!(change(EditAttribute::AdminRevoke, None), "delete");
    assert!(read(EditAttribute::Empty, None).is_none());
}

fn receipt(chat: &str, sender: &str, kind: ReceiptType, ids: usize) -> Receipt {
    let source = info(chat, sender).source;
    Receipt::builder()
        .source(source)
        .message_ids((0..ids).map(|id| format!("MSG{id}").into()).collect())
        .timestamp(time(AT))
        .r#type(kind)
        .offline(false)
        .build()
}

#[test]
fn a_receipt_reports_what_one_person_did() {
    let read = receipts(&receipt(ANN, ANN, ReceiptType::Read, 250));
    let sizes: Vec<usize> = read.iter().map(|receipt| receipt.ids.len()).collect();
    assert_eq!(sizes, [100, 100, 50]);
    assert_eq!(json!(read[0])["status"], "read");

    let mut in_group = receipt(ANN, ANN, ReceiptType::Read, 1);
    in_group.source.is_group = true;
    let mut unmarked = receipt(TEAM, ANN, ReceiptType::Read, 1);
    unmarked.source.is_group = false;
    for ignored in [
        receipt(ANN, ANN, ReceiptType::Retry, 1),
        receipt(ANN, ME, ReceiptType::Read, 1),
        receipt(ANN, ANN, ReceiptType::ReadSelf, 1),
        receipt(TEAM, ANN, ReceiptType::Read, 1),
        receipt(STATUS, ANN, ReceiptType::Read, 1),
        receipt(LIST, ANN, ReceiptType::Read, 1),
        in_group,
        unmarked,
        receipt(ANN, ANN, ReceiptType::Read, 0),
    ] {
        assert!(receipts(&ignored).is_empty());
    }
}

fn ringing(from: &str, action: CallAction) -> IncomingCall {
    IncomingCall::builder()
        .from(jid(from))
        .stanza_id("STANZA1".into())
        .timestamp(time(AT))
        .offline(false)
        .action(action)
        .build()
}

fn offer(group: Option<&str>) -> CallAction {
    CallAction::Offer {
        call_id: "CALL1".into(),
        call_creator: jid(ANN),
        caller_pn: None,
        caller_country_code: None,
        device_class: None,
        joinable: false,
        is_video: true,
        audio: Vec::new(),
        group_jid: group.map(jid),
    }
}

#[test]
fn a_call_is_an_offer_or_missed() {
    let from = "10000000002:3@s.whatsapp.net";
    let call = json!(incoming_call(&ringing(from, offer(None))));
    assert_eq!(
        call,
        json!({ "chat": ANN, "id": "CALL1", "at": AT * 1000, "video": true, "event": "offer" })
    );
    let in_group = json!(incoming_call(&ringing(from, offer(Some(TEAM)))));
    assert_eq!(in_group["chat"], TEAM);
    let accept = CallAction::Accept {
        call_id: "CALL1".into(),
        call_creator: jid(ANN),
        audio: Vec::new(),
    };
    assert!(incoming_call(&ringing(from, accept)).is_none());
    assert_eq!(json!(missed())["event"], "missed");
}

fn missed() -> Option<seira_wa::event::Call> {
    let call = MissedCall::new(jid(ANN), "CALL2".into(), time(AT), MissedReason::Offline);
    missed_call(&call)
}

fn logged_out(reason: ConnectFailureReason) -> ClientEvent {
    let end = LoggedOut::builder().on_connect(true).reason(reason).build();
    ClientEvent::LoggedOut(Box::new(end))
}

#[test]
fn a_connection_event_becomes_a_status() {
    let of = |event: &ClientEvent| json!(connection("n1", event, time(AT)));
    let state = |event| of(&event)["state"].clone();
    assert_eq!(
        state(ClientEvent::Connected(Connected::builder().build())),
        "connected"
    );
    let lost = Disconnected::builder()
        .reason(DisconnectReason::StreamEnded)
        .build();
    assert_eq!(state(ClientEvent::Disconnected(lost)), "disconnected");
    assert_eq!(
        state(logged_out(ConnectFailureReason::LoggedOut)),
        "logged_out"
    );
    // The account is locked, but the device can still be linked.
    assert_eq!(
        state(logged_out(ConnectFailureReason::AccountLocked)),
        "disconnected"
    );
    assert_eq!(
        of(&pause(Duration::from_millis(60_500))),
        json!({ "type": "status", "number": "n1", "state": "paused", "until": (AT + 60) * 1000 })
    );
    assert!(
        of(&pause(Duration::from_secs(u64::MAX)))
            .get("until")
            .is_none()
    );
    assert_eq!(of(&outdated()), json!({ "type": "outdated" }));
}

fn pause(expire: Duration) -> ClientEvent {
    let ban = TemporaryBan::builder()
        .code(TempBanReason::BlockedByUsers)
        .expire(expire)
        .build();
    ClientEvent::TemporaryBan(Box::new(ban))
}

fn outdated() -> ClientEvent {
    ClientEvent::ClientOutdated(ClientOutdated::builder().build())
}

fn team() -> GroupMetadata {
    let mut team = GroupMetadata::new(jid(TEAM));
    team.subject = Some("Team".into());
    let mut me = GroupParticipant::new(jid(MY_LID));
    me.participant_type = ParticipantType::Admin;
    let mut owner = GroupParticipant::new(jid(ANN));
    owner.participant_type = ParticipantType::SuperAdmin;
    team.participants = vec![me, owner, GroupParticipant::new(jid(BEN))];
    team
}

#[test]
fn a_group_shows_its_place_and_its_members() {
    assert_eq!(
        json!(group(&team(), &account())),
        json!({
            "chat": TEAM, "kind": "group", "title": "Team", "member_count": 3, "we_admin": true,
            "admins_only": false, "ephemeral_secs": 0,
            "members": [
                { "member": MY_LID, "role": "admin" },
                { "member": ANN, "role": "owner" },
                { "member": BEN, "role": "member" }
            ]
        })
    );

    let mut community = GroupMetadata::new(jid(TEAM));
    community.is_parent_group = true;
    let community = json!(group(&community, &account()));
    assert_eq!(community["kind"], "community");
    assert!(community.get("we_admin").is_none() && community.get("members").is_none());

    let mut inside = team();
    inside.parent_group_jid = Some(jid("120363000000000009@g.us"));
    let regular = json!(group(&inside, &account()));
    assert_eq!(regular["kind"], "group");
    assert_eq!(regular["parent"], "120363000000000009@g.us");
    inside.is_default_sub_group = true;
    assert_eq!(json!(group(&inside, &account()))["kind"], "announcement");
}

#[test]
fn a_list_of_members_that_is_not_complete_is_left_out() {
    let mut partial = team();
    partial.participant_count = Some(900);
    let partial = json!(group(&partial, &account()));
    assert_eq!(partial["member_count"], 900);
    assert!(partial.get("members").is_none());

    let mut crowd = team();
    crowd.participants = vec![GroupParticipant::new(jid(BEN)); 1025];
    let crowd = json!(group(&crowd, &account()));
    assert_eq!(crowd["member_count"], 1025);
    assert!(crowd.get("members").is_none());
}

#[test]
fn the_details_of_a_group_and_a_channel_stay_inside_the_contract() {
    let mut huge = team();
    huge.subject = Some("t".repeat(257));
    huge.participant_count = Some(u32::MAX);
    huge.ephemeral = Some(GroupEphemeralSettings {
        expiration: Some(u32::MAX),
        trigger: None,
    });
    let huge = json!(group(&huge, &account()));
    assert_eq!(huge["title"], "t".repeat(256));
    assert_eq!(huge["member_count"], 1_000_000_000);
    assert_eq!(huge["ephemeral_secs"], 31_536_000);

    let channel = json!(newsletter(&channel(&"t".repeat(257))));
    assert_eq!(channel["title"], "t".repeat(256));
}

fn channel(name: &str) -> NewsletterMetadata {
    NewsletterMetadata::builder()
        .jid(jid(NEWS))
        .name(name.into())
        .subscriber_count(3)
        .verification(NewsletterVerification::Unverified)
        .state(NewsletterState::Active)
        .role(NewsletterRole::Subscriber)
        .build()
}

/// Zlib data without compression, which every reader of zlib accepts.
fn zlib(data: &[u8]) -> Vec<u8> {
    let mut packed = vec![0x78, 0x01];
    let mut blocks = data.chunks(0xFFFF).peekable();
    while let Some(block) = blocks.next() {
        let length = block.len() as u16;
        packed.push(u8::from(blocks.peek().is_none()));
        packed.extend(length.to_le_bytes());
        packed.extend((!length).to_le_bytes());
        packed.extend(block);
    }
    let (a, b) = data.iter().fold((1_u32, 0_u32), |(a, b), byte| {
        let a = (a + u32::from(*byte)) % 65_521;
        (a, (b + a) % 65_521)
    });
    packed.extend((b << 16 | a).to_be_bytes());
    packed
}

fn stored(id: &str, sender: Option<&str>, content: wa::Message) -> wa::HistorySyncMsg {
    let mut message = wa::WebMessageInfo::default();
    message.key = Some(key(id, Some(sender == Some(ME)), None)).into();
    message.participant = sender.filter(|sender| *sender != ME).map(Into::into);
    message.message = Some(content).into();
    message.message_timestamp = Some(AT as u64);
    let mut entry = wa::HistorySyncMsg::default();
    entry.message = Some(message).into();
    entry
}

fn past(chat: &str, messages: Vec<wa::HistorySyncMsg>) -> wa::Conversation {
    let mut past = wa::Conversation::default();
    past.id = chat.into();
    past.messages = messages;
    past
}

fn part(kind: HistorySyncType, progress: u32, chats: Vec<wa::Conversation>) -> LazyHistorySync {
    let mut sync = wa::HistorySync::default();
    sync.conversations = chats;
    let data = sync.encode_to_vec();
    LazyHistorySync::new(
        zlib(&data).into(),
        data.len(),
        kind as i32,
        None,
        Some(progress),
    )
}

fn batches(part: &LazyHistorySync) -> Vec<HistoryBatch> {
    let history = History::new(part, &account())
        .unwrap()
        .collect::<Result<_, _>>();
    history.unwrap()
}

fn garden() -> LazyHistorySync {
    let mut expiring = stored("H3", None, words("soon gone"));
    let message = expiring.message.as_option_mut().unwrap();
    message.ephemeral_duration = Some(60);
    message.ephemeral_start_timestamp = Some(AT as u64 + 5);
    let mut deleted = stored("H4", Some(BEN), wa::Message::default());
    let message = deleted.message.as_option_mut().unwrap();
    message.message_stub_type = Some(StubType::REVOKE);
    part(
        HistorySyncType::RECENT,
        40,
        vec![
            past(
                ANN,
                vec![
                    stored("H1", None, words("hi")),
                    stored("H2", Some(ME), picture()),
                    expiring,
                ],
            ),
            past(STATUS, vec![stored("S1", Some(ANN), words("a story"))]),
            past(
                TEAM,
                vec![
                    deleted,
                    stored("H5", None, words("whose?")),
                    stored("H6", Some(BEN), poll()),
                ],
            ),
        ],
    )
}

#[test]
fn history_keeps_the_author_and_the_time_of_each_message() {
    let batches = batches(&garden());
    assert_eq!(batches.len(), 1);
    assert_eq!(batches[0].progress, Some(0.4));
    assert!(!batches[0].last);
    let messages = json!(batches[0].messages);
    let row = |at: usize| {
        let message = &messages[at];
        json!([
            message["id"],
            message["sender"],
            message["from_me"],
            message["kind"]
        ])
    };
    assert_eq!(row(0), json!(["H1", ANN, false, "text"]));
    assert_eq!(row(1), json!(["H2", ME, true, "image"]));
    assert_eq!(messages[2]["expires_at"], (AT + 65) * 1000);
    assert_eq!(row(3), json!(["H4", BEN, false, "unsupported"]));
    assert_eq!(messages[3]["change"], "delete");
    // The group message without an author is not there.
    assert_eq!(row(4), json!(["H6", BEN, false, "poll"]));
    assert_eq!(messages.as_array().unwrap().len(), 5);
}

#[test]
fn history_without_a_sender_or_an_expiry_of_its_own_takes_it_from_the_chat_or_the_content() {
    let one = |chat, entry| {
        let batch = batches(&part(
            HistorySyncType::RECENT,
            1,
            vec![past(chat, vec![entry])],
        ));
        json!(batch[0].messages)[0].clone()
    };
    let lid_chat = "20000000002@lid";
    assert_eq!(
        one(lid_chat, stored("H1", Some(ME), words("hi")))["sender"],
        MY_LID
    );
    // Only a group has more than one other person.
    assert_eq!(
        one(ANN, stored("H1", Some(BEN), words("hi")))["sender"],
        ANN
    );

    let fading = context(|context| context.expiration = Some(60));
    let end = |entry| one(ANN, entry).get("expires_at").cloned();
    assert_eq!(
        end(stored("H1", None, fading)),
        Some(json!((AT + 60) * 1000))
    );

    for stub in [StubType::REVOKE, StubType::ADMIN_REVOKE] {
        let mut gone = stored("H1", Some(BEN), words("still here"));
        let message = gone.message.as_option_mut().unwrap();
        message.message_stub_type = Some(stub);
        message.ephemeral_duration = Some(60);
        assert_eq!(
            one(TEAM, gone),
            json!({
                "chat": TEAM, "id": "H1", "sender": BEN, "from_me": false, "at": AT * 1000,
                "kind": "unsupported", "change": "delete"
            })
        );
    }
}

#[test]
fn history_is_read_only_as_far_as_the_next_batch_needs() {
    let long = "\u{1}".repeat(65_536);
    let chats = (0..20).map(|id| past(ANN, vec![stored(&format!("H{id}"), None, words(&long))]));
    let whole = part(HistorySyncType::RECENT, 100, chats.collect());
    let half = whole.compressed_bytes().len() / 2;
    let damaged = LazyHistorySync::new(
        whole.compressed_bytes().slice(..half),
        whole.decompressed_size(),
        whole.sync_type(),
        None,
        Some(100),
    );
    let account = account();
    let mut history = History::new(&damaged, &account).unwrap();
    // The damage is far behind the first batch.
    assert!(!history.next().unwrap().unwrap().messages.is_empty());
    assert!(history.any(|batch| batch.is_err()));
}

#[test]
fn a_batch_has_at_most_100_messages_and_only_the_final_one_is_last() {
    let chat = |start: usize, count: usize| {
        let ids = start..start + count;
        past(
            ANN,
            ids.map(|id| stored(&format!("H{id}"), None, words("hi")))
                .collect(),
        )
    };
    for (kind, progress, sizes, finishes) in [
        (HistorySyncType::RECENT, 100, vec![250], true),
        (HistorySyncType::RECENT, 99, vec![150, 100], false),
        (HistorySyncType::ON_DEMAND, 0, vec![40, 60], true),
        (HistorySyncType::ON_DEMAND, 0, vec![], true),
    ] {
        let mut total = 0;
        let mut chats = Vec::new();
        for size in sizes {
            chats.push(chat(total, size));
            total += size;
        }
        let batches = batches(&part(kind, progress, chats));
        assert_eq!(batches.len(), total.div_ceil(100).max(1));
        let ids = batches.iter().flat_map(|batch| &batch.messages);
        let ids: Vec<_> = ids.map(|message| message.id.as_str().to_owned()).collect();
        assert_eq!(
            ids,
            (0..total).map(|id| format!("H{id}")).collect::<Vec<_>>()
        );
        for (at, batch) in batches.iter().enumerate() {
            assert!(batch.messages.len() <= 100);
            assert_eq!(batch.last, finishes && at + 1 == batches.len());
        }
    }
}

#[test]
fn a_batch_of_long_messages_fits_in_a_frame() {
    // JSON writes each of these as six bytes.
    let long = "\u{1}".repeat(65_536);
    let messages = (0..7).map(|id| stored(&format!("H{id}"), None, words(&long)));
    let batches = batches(&part(
        HistorySyncType::ON_DEMAND,
        0,
        vec![past(ANN, messages.collect())],
    ));
    assert_eq!(
        batches
            .iter()
            .map(|batch| batch.messages.len())
            .sum::<usize>(),
        7
    );
    for batch in &batches {
        let frame = Event::History {
            number: &"n".repeat(64),
            eid: &"e".repeat(64),
            id: Some(&"r".repeat(64)),
            batch,
        };
        assert!(serde_json::to_vec(&frame).unwrap().len() <= MAX_FRAME_BYTES);
    }
}

#[test]
fn history_without_messages_is_skipped_and_damaged_history_is_an_error() {
    let account = account();
    let names = part(HistorySyncType::PUSH_NAME, 0, Vec::new());
    assert!(History::new(&names, &account).is_none());

    let whole = part(
        HistorySyncType::RECENT,
        100,
        vec![past(ANN, vec![stored("H1", None, words("hi"))])],
    );
    let cut = whole.compressed_bytes().slice(..30);
    let damaged = LazyHistorySync::new(
        cut,
        whole.decompressed_size(),
        whole.sync_type(),
        None,
        Some(100),
    );
    let mut history = History::new(&damaged, &account).unwrap();
    assert_eq!(history.next().unwrap().err(), Some(Unreadable));
    assert!(history.next().is_none());
}

/// The file that `shared/whatsapp-wire.test.ts` checks against the contract. After a change, run this
/// test with `SEIRA_WA_WRITE_FIXTURES=1`.
#[test]
fn the_events_for_the_contract_test_are_up_to_date() {
    let number = "n1";
    let mut frames: Vec<Value> = Vec::new();
    let mut add = |event: Event<'_>| frames.push(json!(event));

    let quoting = context(|context| {
        context.stanza_id = Some("OLD1".into());
        context.mentioned_jid = vec![BEN.into()];
    });
    let once = content(|message| message.view_once_message = Some(wrapped(picture())).into());
    let edit = protocol(
        Type::MESSAGE_EDIT,
        key("OLD1", Some(true), None),
        Some(words("new")),
    );
    let delete = protocol(Type::REVOKE, key("OLD1", Some(true), None), None);
    for (at, content) in [quoting, picture(), once, poll(), edit, delete]
        .into_iter()
        .enumerate()
    {
        let message = chat_message(info(TEAM, ANN), content).unwrap();
        let (eid, source) = (&format!("m{at}"), Source::Live);
        add(Event::Msg {
            number,
            eid,
            source,
            message: &message,
        });
    }
    for receipt in &receipts(&receipt(ANN, ANN, ReceiptType::Played, 2)) {
        add(Event::Receipt { number, receipt });
    }
    for batch in &batches(&garden()) {
        add(Event::History {
            number,
            eid: "h1",
            id: Some("r1"),
            batch,
        });
    }
    let team = group(&team(), &account()).unwrap();
    add(Event::Group {
        number,
        group: &team,
    });
    let Some(Arrived::Post(post)) = message(&arrived(info(NEWS, NEWS), picture()), &account())
    else {
        panic!("no post");
    };
    let channels: [Newsletter; 4] = [
        newsletter(&channel("Garden news")).unwrap(),
        post,
        channel_change(EditAttribute::AdminEdit, words("fixed")).unwrap(),
        channel_change(EditAttribute::AdminRevoke, wa::Message::default()).unwrap(),
    ];
    for (at, newsletter) in channels.iter().enumerate() {
        add(Event::Newsletter {
            number,
            eid: &format!("p{at}"),
            newsletter,
        });
    }
    let calls = [incoming_call(&ringing(ANN, offer(None))), missed()];
    for (at, call) in calls.iter().flatten().enumerate() {
        add(Event::Call {
            number,
            eid: &format!("c{at}"),
            call,
        });
    }
    for (at, emoji) in ["\u{2764}\u{FE0F}", ""].iter().enumerate() {
        let content = reaction_to(key("OLD1", None, None), emoji, AT * 1000);
        add(Event::Reaction {
            number,
            eid: &format!("a{at}"),
            reaction: &reaction(info(TEAM, ANN), content).unwrap(),
        });
    }
    for (at, options) in [chosen(&["Rice", "Noodles"]), Vec::new()]
        .iter()
        .enumerate()
    {
        let content = vote_for(key("POLL1", Some(false), Some(BEN)), options, BEN, ANN);
        add(Event::PollVote {
            number,
            eid: &format!("v{at}"),
            vote: &opened(info(TEAM, ANN), content).unwrap(),
        });
    }
    add(Event::Account {
        number,
        addresses: &account().own_addresses(),
    });
    for event in [
        ClientEvent::Connected(Connected::builder().build()),
        logged_out(ConnectFailureReason::LoggedOut),
        pause(Duration::from_secs(60)),
        outdated(),
    ] {
        add(connection(number, &event, time(AT)).unwrap());
    }

    let lines: String = frames.iter().map(|frame| format!("{frame}\n")).collect();
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/events.jsonl");
    if std::env::var_os("SEIRA_WA_WRITE_FIXTURES").is_some() {
        fs::write(&file, &lines).unwrap();
    }
    assert!(
        fs::read_to_string(&file).unwrap() == lines,
        "{} is not up to date",
        file.display()
    );
}

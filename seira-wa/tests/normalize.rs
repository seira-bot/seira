//! Synthetic client events and the wire events that they become.
#![allow(clippy::field_reassign_with_default)]

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use seira_wa::event::{Event, HistoryBatch, Message, Newsletter, Source};
use seira_wa::normalize::{
    Account, Arrived, History, Unreadable, connection, group, incoming_call, message, missed_call,
    newsletter, receipts, view_once_notice,
};
use seira_wa::stdio::MAX_FRAME_BYTES;
use serde_json::{Value, json};
use whatsapp_rust::features::{
    GroupMetadata, GroupParticipant, NewsletterMetadata, NewsletterRole, NewsletterState,
    NewsletterVerification,
};
use whatsapp_rust::protobuf::Message as _;
use whatsapp_rust::types::call::{CallAction, IncomingCall, MissedCall, MissedReason};
use whatsapp_rust::types::events::{
    ClientOutdated, ConnectFailureReason, Connected, DecryptFailMode, Disconnected,
    Event as ClientEvent, InboundMessage, LazyHistorySync, LoggedOut, Receipt, TempBanReason,
    TemporaryBan, UnavailableType, UndecryptableMessage,
};
use whatsapp_rust::types::message::{EditAttribute, MessageInfo, MsgMetaInfo};
use whatsapp_rust::types::presence::ReceiptType;
use whatsapp_rust::wacore::iq::groups::ParticipantType;
use whatsapp_rust::wacore::net::DisconnectReason;
use whatsapp_rust::waproto::whatsapp as wa;
use whatsapp_rust::waproto::whatsapp::message::HistorySyncType;
use whatsapp_rust::waproto::whatsapp::message::protocol_message::Type;
use whatsapp_rust::{Jid, Timestamp};

const ME: &str = "10000000001@s.whatsapp.net";
const MY_LID: &str = "20000000001@lid";
const ANN: &str = "10000000002@s.whatsapp.net";
const BEN: &str = "10000000003@s.whatsapp.net";
const TEAM: &str = "120363000000000001@g.us";
const NEWS: &str = "120363000000000002@newsletter";
const STATUS: &str = "status@broadcast";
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
        Arrived::Post(_) => panic!("a channel post"),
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
    image.media_key = Some(vec![7; 32]);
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
        json!({ "mime": "image/jpeg", "size": 2048, "sha256": "ab".repeat(32) })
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

#[test]
fn a_view_once_message_is_only_a_notice() {
    let mut once = image();
    once.view_once = Some(true);
    once.context_info = Some(wa::ContextInfo::default()).into();
    let marked = content(|message| message.image_message = Some(once).into());
    let inside = content(|message| {
        message.view_once_message_v2 = Some(wrapped(picture())).into();
    });
    let fading =
        content(|message| message.ephemeral_message = Some(wrapped(inside.clone())).into());
    for message in [marked, inside, fading] {
        assert_eq!(
            from_ann(message).unwrap(),
            json!({
                "chat": ANN, "id": "MSG1", "sender": ANN, "from_me": false,
                "at": AT * 1000, "kind": "image"
            })
        );
    }
    let edited = content(|message| message.view_once_message = Some(wrapped(picture())).into());
    let edit = protocol(
        Type::MESSAGE_EDIT,
        key("OLD1", Some(true), None),
        Some(edited),
    );
    assert_eq!(from_ann(edit), None);
}

#[test]
fn only_a_view_once_notice_replaces_a_message_that_the_client_cannot_read() {
    let notice = |unavailable, kind| {
        let notice = UndecryptableMessage::builder()
            .info(Arc::new(info(ANN, ANN)))
            .is_unavailable(unavailable)
            .unavailable_type(kind)
            .decrypt_fail_mode(DecryptFailMode::Show)
            .build();
        view_once_notice(&notice).map(|message| json!(message)["kind"].clone())
    };
    assert_eq!(
        notice(true, UnavailableType::ViewOnce),
        Some(json!("unsupported"))
    );
    assert_eq!(notice(true, UnavailableType::Unknown), None);
    assert_eq!(notice(false, UnavailableType::ViewOnce), None);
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
    assert_eq!(from_ann(delete(key("OLD1", Some(false), None))), None);

    // The admin of a group. The mark comes from WhatsApp and not from the sender.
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
fn status_updates_are_ignored() {
    assert!(chat_message(info(STATUS, ANN), words("hi")).is_none());
    let mut stanza = info(ANN, ANN);
    stanza.is_status_stanza = true;
    assert!(chat_message(stanza, words("hi")).is_none());

    let mut meta = MsgMetaInfo::default();
    meta.is_group_status = true;
    let mut in_group = info(TEAM, ANN);
    in_group.meta_info = Some(Box::new(meta));
    assert!(chat_message(in_group, words("hi")).is_none());
    let posted = content(|message| {
        message.group_status_message_v2 = Some(wrapped(words("hi"))).into();
    });
    assert!(chat_message(info(TEAM, ANN), posted).is_none());
    let marked = context(|context| context.is_group_status = Some(true));
    assert!(chat_message(info(TEAM, ANN), marked).is_none());
}

#[test]
fn signals_and_changes_without_a_place_in_the_contract_give_nothing() {
    let key_share = || Some(wa::message::SenderKeyDistributionMessage::default()).into();
    for signal in [
        wa::Message::default(),
        content(|message| message.sender_key_distribution_message = key_share()),
        content(|message| message.reaction_message = Some(Default::default()).into()),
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

    for ignored in [
        receipt(ANN, ANN, ReceiptType::Retry, 1),
        receipt(ANN, ME, ReceiptType::Read, 1),
        receipt(ANN, ANN, ReceiptType::ReadSelf, 1),
        receipt(TEAM, ANN, ReceiptType::Read, 1),
        receipt(STATUS, ANN, ReceiptType::Read, 1),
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
    message.message_stub_type = Some(wa::web_message_info::StubType::REVOKE);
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
    let channel = NewsletterMetadata::builder()
        .jid(jid(NEWS))
        .name("Garden news".into())
        .subscriber_count(3)
        .verification(NewsletterVerification::Unverified)
        .state(NewsletterState::Active)
        .role(NewsletterRole::Subscriber)
        .build();
    let Some(Arrived::Post(post)) = message(&arrived(info(NEWS, NEWS), picture()), &account())
    else {
        panic!("no post");
    };
    let channels: [Newsletter; 2] = [newsletter(&channel).unwrap(), post];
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

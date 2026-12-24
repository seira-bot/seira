//! Receipts, calls, groups and channels.

use whatsapp_rust::features::{
    GroupMetadata, NewsletterMessage, NewsletterMetadata, NewsletterRole,
};
use whatsapp_rust::types::call::{CallAction, IncomingCall, MissedCall};
use whatsapp_rust::types::events::Receipt as ClientReceipt;
use whatsapp_rust::types::message::EditAttribute;
use whatsapp_rust::types::presence::ReceiptType;
use whatsapp_rust::wacore::iq::groups::ParticipantType;
use whatsapp_rust::wacore_binary::JidExt as _;
use whatsapp_rust::{GroupHierarchy, Jid as ClientJid, SubgroupKind, Timestamp};

use super::message::Envelope;
use super::{Account, address, cut, is_broadcast, message_id, moment};
use crate::event::{
    Call, CallEvent, ChannelRole, Delivery, Group, GroupKind, Member, MemberRole, Newsletter,
    ReactionCount, Receipt,
};

const MAX_IDS: usize = 100;
const MAX_TITLE: usize = 256;
const MAX_MEMBERS: usize = 1024;
const MAX_MEMBER_COUNT: u32 = 1_000_000_000;
const MAX_EPHEMERAL_SECS: u32 = 31_536_000;
const MAX_REACTIONS: usize = 32;
const MAX_EMOJI: usize = 32;
const MAX_REACTION_COUNT: u64 = 1_000_000_000;

/// What happened to messages that the number sent to one person.
///
/// A receipt in a group is about one member, and the wire contract cannot say which one. As the state of
/// the message it would be wrong, so it gives nothing.
pub fn receipts(receipt: &ClientReceipt) -> Vec<Receipt> {
    let source = &receipt.source;
    let status = match receipt.r#type {
        ReceiptType::Delivered => Delivery::Delivered,
        ReceiptType::Read => Delivery::Read,
        ReceiptType::Played => Delivery::Played,
        _ => return Vec::new(),
    };
    if source.is_from_me || source.is_group || source.chat.is_group() || is_broadcast(&source.chat)
    {
        return Vec::new();
    }
    let (Some(chat), Some(at)) = (address(&source.chat), moment(receipt.timestamp)) else {
        return Vec::new();
    };
    let ids: Vec<_> = receipt
        .message_ids
        .iter()
        .filter_map(|id| message_id(id))
        .collect();
    ids.chunks(MAX_IDS)
        .map(|ids| Receipt {
            chat: chat.clone(),
            ids: ids.to_vec(),
            status,
            at,
        })
        .collect()
}

/// A call that rings now. The other steps of a call give `None`; [`missed_call`] reports how it ended.
pub fn incoming_call(call: &IncomingCall) -> Option<Call> {
    let (chat, id, video) = match &call.action {
        CallAction::Offer {
            call_id,
            is_video,
            group_jid,
            ..
        } => (group_jid.as_ref().unwrap_or(&call.from), call_id, *is_video),
        CallAction::OfferNotice {
            call_id, is_video, ..
        } => (&call.from, call_id, *is_video),
        _ => return None,
    };
    ring(chat, id, call.timestamp?, video, CallEvent::Offer)
}

/// The client does not say whether a missed call had video, so `video` is false.
pub fn missed_call(call: &MissedCall) -> Option<Call> {
    ring(
        &call.from,
        &call.call_id,
        call.timestamp,
        false,
        CallEvent::Missed,
    )
}

fn ring(chat: &ClientJid, id: &str, at: Timestamp, video: bool, event: CallEvent) -> Option<Call> {
    Some(Call {
        chat: address(chat)?,
        id: message_id(id)?,
        at: moment(at)?,
        video,
        event,
    })
}

/// The details of a group or a community, as WhatsApp gives them on request.
pub fn group(group: &GroupMetadata, account: &Account) -> Option<Group> {
    let (kind, parent) = match group.hierarchy() {
        GroupHierarchy::Community => (GroupKind::Community, None),
        GroupHierarchy::Subgroup {
            parent,
            kind: SubgroupKind::Announcement,
        } => (GroupKind::Announcement, Some(parent)),
        GroupHierarchy::Subgroup { parent, .. } => (GroupKind::Group, Some(parent)),
        _ => (GroupKind::Group, None),
    };
    let people = &group.participants;
    let count = group
        .participant_count
        .map(|count| count.min(MAX_MEMBER_COUNT))
        .or_else(|| u32::try_from(people.len()).ok().filter(|&count| count > 0));
    let me = people.iter().find(|person| {
        let addresses = [
            Some(&person.jid),
            person.phone_number.as_ref(),
            person.lid.as_ref(),
        ];
        addresses.into_iter().flatten().any(|jid| account.is(jid))
    });
    let members: Option<Vec<Member>> = people
        .iter()
        .map(|person| {
            Some(Member {
                member: address(&person.jid)?,
                role: match person.participant_type {
                    ParticipantType::Member => MemberRole::Member,
                    ParticipantType::Admin => MemberRole::Admin,
                    ParticipantType::SuperAdmin => MemberRole::Owner,
                },
            })
        })
        .collect();
    let complete = |members: &Vec<Member>| {
        (1..=MAX_MEMBERS).contains(&members.len()) && count == u32::try_from(members.len()).ok()
    };
    Some(Group {
        chat: address(&group.id)?,
        kind,
        title: group
            .subject
            .as_deref()
            .and_then(|title| cut(title, MAX_TITLE)),
        parent: parent.as_ref().and_then(address),
        member_count: count,
        we_admin: me.map(|me| me.is_admin()),
        admins_only: group.is_announcement,
        ephemeral_secs: group
            .ephemeral
            .as_ref()
            .and_then(|ephemeral| ephemeral.expiration)
            .unwrap_or(0)
            .min(MAX_EPHEMERAL_SECS),
        members: members.filter(complete),
    })
}

/// The details of a channel that the number follows.
pub fn newsletter(channel: &NewsletterMetadata) -> Option<Newsletter> {
    Some(Newsletter {
        chat: address(&channel.jid)?,
        title: cut(&channel.name, MAX_TITLE),
        role: match channel.role {
            Some(NewsletterRole::Owner) => Some(ChannelRole::Owner),
            Some(NewsletterRole::Admin) => Some(ChannelRole::Admin),
            Some(NewsletterRole::Subscriber) => Some(ChannelRole::Subscriber),
            Some(NewsletterRole::Guest) => Some(ChannelRole::Guest),
            _ => None,
        },
        post: None,
        reactions: None,
    })
}

/// A post as the channel gives it on request, with the reactions that it has now.
pub fn post(
    channel: &ClientJid,
    post: &NewsletterMessage,
    account: &Account,
) -> Option<Newsletter> {
    // The time of an edited post moves with the edit.
    let written = post.original_timestamp.unwrap_or(post.timestamp);
    let envelope = Envelope {
        chat: channel,
        chat_alt: None,
        id: match &post.message_id {
            Some(id) => id.to_string(),
            None => post.server_id.to_string(),
        },
        sender: channel,
        sender_alt: None,
        from_me: post.is_sender,
        at: moment(Timestamp::from_secs(i64::try_from(written).ok()?)?)?,
        by_admin: false,
        expires_at: None,
        answers: None,
        // An empty post says nothing about a newer kind of message: the channel also gives lines without content.
        live: false,
    };
    let message = match (&post.edit, &post.message) {
        (EditAttribute::AdminRevoke, _) => envelope.deleted(),
        (EditAttribute::AdminEdit, Some(content)) => envelope.edited(&envelope.id, content),
        (_, Some(content)) => envelope.message(content, account),
        (_, None) => None,
    }?;
    let reactions = post.reactions.iter();
    let reactions = reactions.filter_map(|reaction| {
        Some(ReactionCount {
            emoji: cut(&reaction.code, MAX_EMOJI).filter(|emoji| *emoji == reaction.code)?,
            count: reaction.count.min(MAX_REACTION_COUNT),
        })
    });
    Some(Newsletter {
        chat: message.chat.clone(),
        title: None,
        role: None,
        post: Some(message),
        reactions: Some(reactions.take(MAX_REACTIONS).collect()),
    })
}

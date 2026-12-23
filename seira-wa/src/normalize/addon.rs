//! What a person adds to a message of a chat: a reaction or a poll vote.
//!
//! The chat and the person come from the envelope. The content only claims them, so it names the message
//! and nothing else.

use whatsapp_rust::Jid as ClientJid;
use whatsapp_rust::types::message::MessageSource;
use whatsapp_rust::wacore::poll::{PollVoteCiphertext, decrypt_poll_vote_with_secret};
use whatsapp_rust::wacore_binary::JidExt as _;
use whatsapp_rust::waproto::whatsapp as wa;

use super::message::hex_sha256;
use super::{Account, address, message_id};
use crate::command::{Jid, MessageId};
use crate::event::{PollVote, Reaction};

/// The length of an emoji in the wire contract, in UTF-16 units.
const MAX_EMOJI: usize = 32;
/// `WA_MAX_POLL_OPTIONS` in `shared/whatsapp-wire.ts`.
const MAX_OPTIONS: usize = 12;

/// An addon without what it adds.
pub(super) struct Addon<'a> {
    pub chat: &'a ClientJid,
    pub source: &'a MessageSource,
    /// When WhatsApp got it, in whole seconds.
    pub at: i64,
}

impl Addon<'_> {
    /// WhatsApp sends an empty emoji when a person takes the reaction back.
    pub fn reaction(
        &self,
        reaction: &wa::message::ReactionMessage,
        account: &Account,
    ) -> Option<Reaction> {
        let emoji = reaction.text.as_deref().unwrap_or_default();
        // A part of an emoji is a different one, so a long text is refused and not cut.
        if emoji.encode_utf16().count() > MAX_EMOJI {
            return None;
        }
        Some(Reaction {
            chat: address(self.chat)?,
            message: message_id(reaction.key.as_option()?.id.as_deref()?)?,
            sender: address(&self.source.sender)?,
            sender_alt: account.alias(self.source).and_then(address),
            emoji: (!emoji.is_empty()).then(|| emoji.to_owned()),
            at: self.made_at(reaction.sender_timestamp_ms),
        })
    }

    /// `None` for a new option of a poll, which is not a vote.
    pub fn vote(
        &self,
        update: &wa::message::PollUpdateMessage,
        account: &Account,
    ) -> Option<SealedVote> {
        let key = update.poll_creation_message_key.as_option()?;
        let vote = update.vote.as_option()?;
        let voters = if self.source.is_from_me {
            account.addresses(&self.source.sender)
        } else {
            distinct([Some(&self.source.sender), self.source.sender_alt.as_ref()])
        };
        // The key is written by the voter, so `from_me` means the voter also here.
        let creators = if key.from_me == Some(true) {
            voters.clone()
        } else if self.chat.is_group() {
            let creator: ClientJid = key.participant.as_deref()?.parse().ok()?;
            if account.is(&creator) {
                account.addresses(&creator)
            } else {
                distinct([Some(&creator), None])
            }
        } else if self.source.is_from_me {
            distinct([Some(self.chat), self.source.recipient_alt.as_ref()])
        } else {
            account.addresses(account.sender_in(self.chat))
        };
        Some(SealedVote {
            chat: address(self.chat)?,
            poll: message_id(key.id.as_deref()?)?,
            voter: address(&self.source.sender)?,
            voter_alt: account.alias(self.source).and_then(address),
            at: self.made_at(update.sender_timestamp_ms),
            creators,
            voters,
            payload: vote.enc_payload.clone()?,
            iv: vote.enc_iv.clone()?,
        })
    }

    /// The time of WhatsApp decides. The clock of the sender can be wrong, so it only puts two changes in
    /// the same second in order.
    fn made_at(&self, claimed: Option<i64>) -> i64 {
        claimed.map_or(self.at, |claimed| claimed.clamp(self.at, self.at + 999))
    }
}

/// A poll vote that only the secret of the poll opens. The client does not open it: it keeps the secret of
/// a poll under the chat, the creator and the id of the poll.
///
/// Without the secret the vote stays unknown. WhatsApp cannot send it in a form that opens, so the caller
/// drops it and may confirm it.
pub struct SealedVote {
    chat: Jid,
    poll: MessageId,
    voter: Jid,
    voter_alt: Option<Jid>,
    at: i64,
    creators: Vec<ClientJid>,
    voters: Vec<ClientJid>,
    payload: Vec<u8>,
    iv: Vec<u8>,
}

impl SealedVote {
    pub fn poll(&self) -> &MessageId {
        &self.poll
    }

    /// The addresses that the creator of the poll is known by, as the voter claims. The right secret opens
    /// a vote only with the real one.
    pub fn creators(&self) -> &[ClientJid] {
        &self.creators
    }

    /// `alias` is one more address of the creator, when the client knows one.
    ///
    /// `None` when `secret` does not open the vote, or when its content is outside the wire contract.
    pub fn open(&self, secret: &[u8], alias: Option<&ClientJid>) -> Option<PollVote> {
        let ciphertext = PollVoteCiphertext {
            enc_payload: &self.payload,
            enc_iv: &self.iv,
        };
        let chosen = self.creators.iter().chain(alias).find_map(|creator| {
            let creator = creator.to_non_ad_string();
            self.voters.iter().find_map(|voter| {
                let voter = voter.to_non_ad_string();
                let poll = self.poll.as_str();
                decrypt_poll_vote_with_secret(ciphertext, secret, poll, &creator, &voter).ok()
            })
        })?;
        let mut options = chosen
            .iter()
            .map(|option| hex_sha256(option))
            .collect::<Option<Vec<_>>>()?;
        options.sort_unstable();
        options.dedup();
        (options.len() <= MAX_OPTIONS).then(|| PollVote {
            chat: self.chat.clone(),
            poll: self.poll.clone(),
            voter: self.voter.clone(),
            voter_alt: self.voter_alt.clone(),
            options,
            at: self.at,
        })
    }
}

/// The addresses without the device, each one once.
pub(super) fn distinct<const N: usize>(addresses: [Option<&ClientJid>; N]) -> Vec<ClientJid> {
    let mut result = Vec::with_capacity(N);
    for address in addresses.into_iter().flatten() {
        let address = address.to_user_jid();
        if !result.contains(&address) {
            result.push(address);
        }
    }
    result
}

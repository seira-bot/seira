//! Somebody who writes to the client. They encrypt and decrypt with keys of their own, like a phone.

use std::sync::Arc;

use tokio::sync::Mutex;
use whatsapp_rust::protobuf::Message as _;
use whatsapp_rust::store::persistence_manager::PersistenceManager;
use whatsapp_rust::store::signal_adapter::SignalProtocolStoreAdapter;
use whatsapp_rust::store::signal_cache::SignalStoreCache;
use whatsapp_rust::wacore::libsignal::protocol::{
    CiphertextMessage, IdentityKey, PreKeyBundle, PreKeySignalMessage, PublicKey, SignalMessage,
    UsePQRatchet, message_decrypt, message_encrypt, process_prekey_bundle,
};
use whatsapp_rust::wacore::messages::MessageUtils;
use whatsapp_rust::wacore::store::InMemoryBackend;
use whatsapp_rust::wacore::types::jid::JidExt as _;
use whatsapp_rust::wacore_binary::Node;
use whatsapp_rust::waproto::whatsapp as wa;
use whatsapp_rust::{Jid, NodeBuilder};

pub struct Person {
    pub jid: Jid,
    /// The keys that the server gives to others who write to this person.
    pub bundle: Node,
    keys: Mutex<SignalProtocolStoreAdapter>,
}

/// The public keys of the client, from its registration.
pub struct Registration {
    id: u32,
    identity: PublicKey,
    signed_id: u32,
    signed: PublicKey,
    signature: Vec<u8>,
}

impl Registration {
    pub fn read(payload: &[u8]) -> Option<Self> {
        let payload = wa::ClientPayload::decode_from_slice(payload).ok()?;
        let device = payload.device_pairing_data.into_option()?;
        let number = |bytes: Vec<u8>| {
            bytes
                .iter()
                .fold(0, |sum, byte| sum << 8 | u32::from(*byte))
        };
        let key = |bytes: Vec<u8>| PublicKey::from_djb_public_key_bytes(&bytes).ok();
        Some(Self {
            id: number(device.e_regid?),
            identity: key(device.e_ident?)?,
            signed_id: number(device.e_skey_id?),
            signed: key(device.e_skey_val?)?,
            signature: device.e_skey_sig?,
        })
    }

    fn bundle(&self, device: &Jid) -> PreKeyBundle {
        PreKeyBundle::new(
            self.id,
            u32::from(device.device).into(),
            None,
            self.signed_id.into(),
            self.signed,
            self.signature.clone(),
            IdentityKey::new(self.identity),
        )
        .unwrap()
    }
}

impl Person {
    pub async fn new(jid: &str) -> Self {
        let jid: Jid = jid.parse().unwrap();
        let store = PersistenceManager::new(Arc::new(InMemoryBackend::new())).await;
        let store = Arc::new(store.unwrap());
        let device = store.get_device_snapshot();
        let bytes =
            |tag: &'static str, bytes: &[u8]| NodeBuilder::new(tag).bytes(bytes.to_vec()).build();
        let signed = NodeBuilder::new("skey").children([
            bytes("id", &device.signed_pre_key_id.to_be_bytes()[1..]),
            bytes("value", device.signed_pre_key.public_key.public_key_bytes()),
            bytes("signature", &device.signed_pre_key_signature),
        ]);
        let bundle = NodeBuilder::new("user").attr("jid", jid.clone()).children([
            bytes("registration", &device.registration_id.to_be_bytes()),
            bytes("type", &[5]),
            bytes(
                "identity",
                device.identity_key.public_key.public_key_bytes(),
            ),
            signed.build(),
        ]);
        Self {
            jid,
            bundle: bundle.build(),
            keys: Mutex::new(SignalProtocolStoreAdapter::new(
                store,
                Arc::new(SignalStoreCache::new()),
            )),
        }
    }

    /// The `enc` part of a stanza to the client.
    pub async fn encrypt(&self, to: &Jid, keys: &Registration, message: &wa::Message) -> Node {
        let address = to.to_protocol_address();
        let mut stores = self.keys.lock().await;
        let stores = &mut *stores;
        let known = whatsapp_rust::wacore::libsignal::protocol::SessionStore::has_session(
            &stores.session_store,
            &address,
        );
        if !known.await.unwrap() {
            process_prekey_bundle(
                &address,
                &mut stores.session_store,
                &mut stores.identity_store,
                &keys.bundle(to),
                &mut rand::rng(),
                UsePQRatchet::No,
            )
            .await
            .unwrap();
        }
        let encrypted = message_encrypt(
            &MessageUtils::encode_and_pad(message),
            &address,
            &mut stores.session_store,
            &mut stores.identity_store,
        )
        .await
        .unwrap();
        let kind = match encrypted {
            CiphertextMessage::PreKeySignalMessage(_) => "pkmsg",
            _ => "msg",
        };
        NodeBuilder::new("enc")
            .attr("type", kind)
            .attr("v", "2")
            .bytes(encrypted.serialize().to_vec())
            .build()
    }

    /// Reads the part of a message that the client encrypted for this person.
    pub async fn decrypt(&self, from: &Jid, stanza: &Node) -> wa::Message {
        let stanza = stanza.as_node_ref();
        let parts = stanza.get_optional_child("participants");
        let mine = parts
            .and_then(|parts| {
                let mut parts = parts.children()?.iter();
                parts.find(|to| to.attrs().optional_jid("jid").as_ref() == Some(&self.jid))
            })
            .unwrap_or(&stanza);
        let encrypted = mine.get_optional_child("enc").unwrap();
        let bytes = encrypted.content_bytes().unwrap();
        let kind = encrypted.attrs().optional_string("type").unwrap();
        let encrypted = if kind == "pkmsg" {
            CiphertextMessage::PreKeySignalMessage(PreKeySignalMessage::try_from(bytes).unwrap())
        } else {
            CiphertextMessage::SignalMessage(SignalMessage::try_from(bytes).unwrap())
        };
        let mut stores = self.keys.lock().await;
        let stores = &mut *stores;
        let plain = message_decrypt(
            &encrypted,
            &from.to_protocol_address(),
            &mut stores.session_store,
            &mut stores.identity_store,
            &mut stores.pre_key_store,
            &stores.signed_pre_key_store,
            &mut rand::rng(),
            UsePQRatchet::No,
        )
        .await
        .unwrap()
        .plaintext;
        let length = MessageUtils::unpadded_message_len(&plain, 2).unwrap();
        wa::Message::decode_from_slice(&plain[..length]).unwrap()
    }
}

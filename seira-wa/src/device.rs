//! The store of one device. It gives everything to the store of the client, and seals what holds the
//! content of a message.

use std::collections::HashMap;
use std::sync::Arc;

use whatsapp_rust::Jid;
use whatsapp_rust::async_trait;
use whatsapp_rust::bytes::Bytes;
use whatsapp_rust::store::SqliteStore;
use whatsapp_rust::wacore::appstate::hash::HashState;
use whatsapp_rust::wacore::appstate::processor::AppStateMutationMAC;
use whatsapp_rust::wacore::store::error::{Result, StoreError};
use whatsapp_rust::wacore::store::traits::*;
use whatsapp_rust::wacore::types::labels::{ChatLabelsView, LabelCommit};

use crate::seal::{OVERHEAD, Place, Seal};

/// The tables of the client that hold the content of messages.
const PENDING: &str = "pending_inbound_messages";
const SENT: &str = "sent_messages";

#[derive(Clone)]
pub struct DeviceData {
    store: SqliteStore,
    seal: Arc<Seal>,
}

/// Implements a trait of the client. Each method in the list goes to the same method of its own store.
///
/// A method that is not in a list gets the default of the client, which can be slower or do nothing. So
/// compare the lists with the traits when the revision of the client changes. Look also for a migration that
/// changes an address or an id in [`PENDING`] or [`SENT`]: a sealed value opens only with the old ones.
macro_rules! forward {
    (
        $name:ident {
            $(fn $method:ident($($argument:ident: $kind:ty),* $(,)?) -> $result:ty;)*
        }
        { $($own:tt)* }
    ) => {
        #[async_trait]
        impl $name for DeviceData {
            $(async fn $method(&self, $($argument: $kind),*) -> $result {
                self.store.$method($($argument),*).await
            })*
            $($own)*
        }
    };
}

impl DeviceData {
    /// The phone number address and the other address of the account, once the device is linked.
    pub async fn addresses(&self) -> Option<(Jid, Option<Jid>)> {
        let device = DeviceStore::load(&self.store).await.ok()??;
        Some((device.pn?, device.lid))
    }

    pub fn new(store: SqliteStore, seal: Arc<Seal>) -> Self {
        Self { store, seal }
    }

    pub fn device_id(&self) -> i32 {
        self.store.device_id()
    }

    fn seal(&self, table: &str, row: &[&str], content: &[u8]) -> Vec<u8> {
        let device_id = self.device_id();
        let place = Place {
            table,
            device_id,
            row,
        };
        self.seal.seal(&place, content)
    }

    fn open(&self, table: &str, row: &[&str], sealed: &[u8]) -> Result<Vec<u8>> {
        let device_id = self.device_id();
        let place = Place {
            table,
            device_id,
            row,
        };
        let content = self.seal.open(&place, sealed);
        content.ok_or_else(|| StoreError::Validation("sealed content does not open".into()))
    }

    fn seal_pending(
        &self,
        key: &PendingInboundKey<'_>,
        content: &PendingInboundPayload,
        max_bytes: usize,
    ) -> Result<PendingInboundPayload> {
        if content.bytes().len() > max_bytes {
            return Err(StoreError::Validation(
                "pending message is too large".into(),
            ));
        }
        let sealed = self.seal(PENDING, &row(key), content.bytes());
        Ok(PendingInboundPayload::new(sealed.into(), content.lease()))
    }

    fn open_pending(
        &self,
        key: &PendingInboundKey<'_>,
        sealed: PendingInboundRecord,
    ) -> Result<PendingInboundRecord> {
        let content = self.open(PENDING, &row(key), sealed.bytes())?;
        Ok(PendingInboundRecord::new(content, sealed.lease()))
    }

    /// The revision of the stored bytes, for the revision of the content that the client knows. When the
    /// content is not that one any more, this returns a revision that no row has.
    ///
    /// The client lets nobody else change the row between this and the change that follows.
    async fn stored_revision(
        &self,
        key: PendingInboundKey<'_>,
        expected: PendingInboundRevision,
        max_bytes: usize,
        lease: PendingInboundLease,
    ) -> Result<PendingInboundRevision> {
        if expected == PendingInboundRevision::missing() {
            return Ok(expected);
        }
        let stored = self
            .store
            .read_pending_inbound_bounded(key, max_bytes + OVERHEAD, lease)
            .await?;
        if let Some(sealed) = stored {
            let revision = sealed.revision();
            if self.open_pending(&key, sealed)?.revision() == expected {
                return Ok(revision);
            }
        }
        Ok(expected)
    }
}

fn row<'a>(key: &PendingInboundKey<'a>) -> [&'a str; 3] {
    [key.chat, key.sender, key.id]
}

forward! {
    SignalStore {
        fn put_identity(address: &str, key: [u8; 32]) -> Result<()>;
        fn put_identities_batch(identities: &[(Arc<str>, [u8; 32])]) -> Result<()>;
        fn load_identity(address: &str) -> Result<Option<[u8; 32]>>;
        fn load_identities_batch(addresses: &[Arc<str>]) -> Result<Option<Vec<(Arc<str>, [u8; 32])>>>;
        fn delete_identity(address: &str) -> Result<()>;
        fn delete_identities_batch(addresses: &[Arc<str>]) -> Result<()>;
        fn get_session(address: &str) -> Result<Option<Bytes>>;
        fn put_session(address: &str, session: &[u8]) -> Result<()>;
        fn put_sessions_batch(sessions: &[(Arc<str>, Bytes)]) -> Result<()>;
        fn get_sessions_batch(addresses: &[Arc<str>]) -> Result<Vec<(Arc<str>, Bytes)>>;
        fn delete_session(address: &str) -> Result<()>;
        fn delete_sessions_batch(addresses: &[Arc<str>]) -> Result<()>;
        fn has_session(address: &str) -> Result<bool>;
        fn has_signal_state_for_user(user: &str) -> Result<bool>;
        fn get_signal_addresses_for_user(user: &str) -> Result<Vec<Arc<str>>>;
        fn store_prekey(id: u32, record: &[u8], uploaded: bool) -> Result<()>;
        fn store_prekeys_batch(keys: &[(u32, Bytes)], uploaded: bool) -> Result<()>;
        fn store_packed_prekeys(keys: PackedPreKeys, uploaded: bool) -> Result<()>;
        fn load_prekey(id: u32) -> Result<Option<Bytes>>;
        fn load_prekeys_batch(ids: &[u32]) -> Result<Vec<(u32, Bytes)>>;
        fn mark_prekeys_uploaded(ids: &[u32]) -> Result<()>;
        fn remove_prekey(id: u32) -> Result<()>;
        fn remove_prekeys_batch(ids: &[u32]) -> Result<()>;
        fn get_max_prekey_id() -> Result<u32>;
        fn store_signed_prekey(id: u32, record: &[u8]) -> Result<()>;
        fn load_signed_prekey(id: u32) -> Result<Option<Vec<u8>>>;
        fn load_all_signed_prekeys() -> Result<Vec<(u32, Vec<u8>)>>;
        fn remove_signed_prekey(id: u32) -> Result<()>;
        fn put_sender_key(address: &str, record: &[u8]) -> Result<()>;
        fn put_sender_keys_batch(sender_keys: &[(Arc<str>, Bytes)]) -> Result<()>;
        fn get_sender_key(address: &str) -> Result<Option<Vec<u8>>>;
        fn delete_sender_key(address: &str) -> Result<()>;
        fn delete_sender_keys_batch(addresses: &[Arc<str>]) -> Result<()>;
    }
    {}
}

forward! {
    AppSyncStore {
        fn get_sync_key(key_id: &[u8]) -> Result<Option<AppStateSyncKey>>;
        fn set_sync_key(key_id: &[u8], key: AppStateSyncKey) -> Result<()>;
        fn get_version(name: &str) -> Result<Option<HashState>>;
        fn delete_version(name: &str) -> Result<()>;
        fn set_version(name: &str, state: HashState) -> Result<()>;
        fn put_mutation_macs(name: &str, version: u64, mutations: &[AppStateMutationMAC]) -> Result<()>;
        fn get_mutation_mac(name: &str, index_mac: &[u8]) -> Result<Option<Vec<u8>>>;
        fn get_mutation_macs(name: &str, index_macs: &[[u8; 32]]) -> Result<HashMap<[u8; 32], Vec<u8>>>;
        fn delete_mutation_macs(name: &str, index_macs: &[Vec<u8>]) -> Result<()>;
        fn commit_patch(name: &str, state: HashState, removed_index_macs: &[Vec<u8>], added: &[AppStateMutationMAC]) -> Result<()>;
        fn clear_mutation_macs(name: &str) -> Result<()>;
        fn get_latest_sync_key_id() -> Result<Option<Vec<u8>>>;
        fn commit_patch_with_labels(name: &str, state: HashState, removed_index_macs: &[Vec<u8>], added: &[AppStateMutationMAC], label_commit: Option<LabelCommit<'_>>) -> Result<()>;
        fn commit_snapshot_with_labels(name: &str, state: HashState, mutation_macs: &[AppStateMutationMAC], label_commit: Option<LabelCommit<'_>>) -> Result<()>;
        fn set_version_with_labels(name: &str, state: HashState, label_commit: Option<LabelCommit<'_>>) -> Result<()>;
        fn read_chat_labels() -> Result<ChatLabelsView>;
    }
    {}
}

forward! {
    MsgSecretStore {
        fn put_msg_secret(chat: &str, sender: &str, msg_id: &str, secret: &[u8; whatsapp_rust::wacore::reporting_token::MESSAGE_SECRET_SIZE]) -> Result<()>;
        fn put_msg_secrets(entries: Vec<MsgSecretEntry>) -> Result<usize>;
        fn get_stored_msg_secret(chat: &str, sender: &str, msg_id: &str) -> Result<Option<StoredMessageSecret>>;
        fn get_msg_secret(chat: &str, sender: &str, msg_id: &str) -> Result<Option<Vec<u8>>>;
        fn delete_expired_msg_secrets(cutoff_timestamp: i64) -> Result<u32>;
    }
    {}
}

forward! {
    DeviceStore {
        fn save(device: &whatsapp_rust::wacore::store::Device) -> Result<()>;
        fn initialize_mobile_device(device: &whatsapp_rust::wacore::store::Device) -> Result<()>;
        fn load() -> Result<Option<whatsapp_rust::wacore::store::Device>>;
        fn exists() -> Result<bool>;
        fn create() -> Result<i32>;
        fn resource_report() -> whatsapp_rust::wacore::stats::StorageResourceReport;
        fn maintenance() -> Result<()>;
    }
    {
        /// The client would write a copy of the whole store, with a message that it cannot read, next to it.
        async fn snapshot_db(&self, _name: &str, _extra_content: Option<&[u8]>) -> Result<()> {
            Ok(())
        }
    }
}

forward! {
    ProtocolStore {
        fn get_sender_key_devices(group_jid: &str) -> Result<Vec<(String, bool)>>;
        fn set_sender_key_status(group_jid: &str, entries: &[(&str, bool)]) -> Result<()>;
        fn clear_sender_key_devices(group_jid: &str) -> Result<()>;
        fn delete_sender_key_device_rows(device_jids: &[&str]) -> Result<()>;
        fn clear_all_sender_key_devices() -> Result<()>;
        fn get_lid_mapping(lid: &str) -> Result<Option<LidPnMappingEntry>>;
        fn get_pn_mapping(phone: &str) -> Result<Option<LidPnMappingEntry>>;
        fn put_lid_mapping(entry: &LidPnMappingEntry) -> Result<()>;
        fn put_lid_mappings(entries: &[LidPnMappingEntry]) -> Result<()>;
        fn get_all_lid_mappings() -> Result<Vec<LidPnMappingEntry>>;
        fn save_base_key(address: &str, message_id: &str, base_key: &[u8]) -> Result<()>;
        fn has_same_base_key(address: &str, message_id: &str, current_base_key: &[u8]) -> Result<bool>;
        fn delete_base_key(address: &str, message_id: &str) -> Result<()>;
        fn delete_expired_base_keys(cutoff_timestamp: i64) -> Result<u32>;
        fn update_device_list(record: DeviceListRecord) -> Result<()>;
        fn update_device_lists(records: Vec<DeviceListRecord>) -> Result<()>;
        fn get_devices(user: &str) -> Result<Option<DeviceListRecord>>;
        fn get_devices_batch(users: &[&str]) -> Result<Vec<DeviceListRecord>>;
        fn delete_devices(user: &str) -> Result<()>;
        fn get_group_metadata(group_jid: &str) -> Result<Option<Vec<u8>>>;
        fn put_group_metadata(group_jid: &str, blob: &[u8]) -> Result<()>;
        fn delete_group_metadata(group_jid: &str) -> Result<()>;
        fn get_tc_token(jid: &str) -> Result<Option<TcTokenEntry>>;
        fn get_tc_tokens(jids: &[String]) -> Result<Vec<Option<TcTokenEntry>>>;
        fn put_tc_token(jid: &str, entry: &TcTokenEntry) -> Result<()>;
        fn delete_tc_token(jid: &str) -> Result<()>;
        fn get_all_tc_token_jids() -> Result<Vec<String>>;
        fn delete_expired_tc_tokens(token_cutoff: i64, sender_cutoff: i64) -> Result<u32>;
        fn touch_tc_token_sender_timestamp(jid: &str, sender_timestamp: i64) -> Result<()>;
        fn store_received_tc_token(jid: &str, token: &[u8], token_timestamp: i64) -> Result<()>;
        fn delete_expired_sent_messages(cutoff_timestamp: i64) -> Result<u32>;
        fn delete_pending_inbound(chat: &str, sender: &str, id: &str) -> Result<()>;
        fn delete_expired_pending_inbound(cutoff_timestamp: i64) -> Result<u32>;
        fn delete_pending_inbound_batch(keys: &[PendingInboundKey<'_>]) -> Result<()>;
    }
    {
        async fn store_sent_message(
            &self,
            chat_jid: &str,
            message_id: &str,
            payload: &[u8],
        ) -> Result<()> {
            let sealed = self.seal(SENT, &[chat_jid, message_id], payload);
            self.store.store_sent_message(chat_jid, message_id, &sealed).await
        }

        async fn get_sent_message(
            &self,
            chat_jid: &str,
            message_id: &str,
        ) -> Result<Option<Vec<u8>>> {
            let sealed = self.store.get_sent_message(chat_jid, message_id).await?;
            let open = |sealed: Vec<u8>| self.open(SENT, &[chat_jid, message_id], &sealed);
            sealed.map(open).transpose()
        }

        async fn take_sent_message(
            &self,
            chat_jid: &str,
            message_id: &str,
        ) -> Result<Option<Vec<u8>>> {
            let sealed = self.store.take_sent_message(chat_jid, message_id).await?;
            let open = |sealed: Vec<u8>| self.open(SENT, &[chat_jid, message_id], &sealed);
            sealed.map(open).transpose()
        }

        async fn store_pending_inbound(
            &self,
            chat: &str,
            sender: &str,
            id: &str,
            message: &[u8],
        ) -> Result<()> {
            let sealed = self.seal(PENDING, &[chat, sender, id], message);
            self.store.store_pending_inbound(chat, sender, id, &sealed).await
        }

        async fn get_pending_inbound(
            &self,
            chat: &str,
            sender: &str,
            id: &str,
        ) -> Result<Option<Vec<u8>>> {
            let sealed = self.store.get_pending_inbound(chat, sender, id).await?;
            let open = |sealed: Vec<u8>| self.open(PENDING, &[chat, sender, id], &sealed);
            sealed.map(open).transpose()
        }

        async fn read_pending_inbound_bounded(
            &self,
            key: PendingInboundKey<'_>,
            max_bytes: usize,
            lease: PendingInboundLease,
        ) -> Result<Option<PendingInboundRecord>> {
            let sealed = self
                .store
                .read_pending_inbound_bounded(key, max_bytes + OVERHEAD, lease)
                .await?;
            sealed.map(|sealed| self.open_pending(&key, sealed)).transpose()
        }

        async fn read_pending_inbound_group_bounded(
            &self,
            key: PendingInboundKey<'_>,
            max_bytes: usize,
            lease: PendingInboundLease,
        ) -> Result<Option<(String, PendingInboundRecord)>> {
            let found = self
                .store
                .read_pending_inbound_group_bounded(key, max_bytes + OVERHEAD, lease)
                .await?;
            let Some((sender, sealed)) = found else {
                return Ok(None);
            };
            let key = PendingInboundKey { sender: &sender, ..key };
            let record = self.open_pending(&key, sealed)?;
            Ok(Some((sender, record)))
        }

        async fn replace_pending_inbound_if(
            &self,
            key: PendingInboundKey<'_>,
            expected: PendingInboundRevision,
            replacement: PendingInboundPayload,
            max_bytes: usize,
        ) -> Result<PendingInboundMutation> {
            let sealed = self.seal_pending(&key, &replacement, max_bytes)?;
            let expected = self
                .stored_revision(key, expected, max_bytes, replacement.lease())
                .await?;
            self.store
                .replace_pending_inbound_if(key, expected, sealed, max_bytes + OVERHEAD)
                .await
        }

        fn supports_pending_insert_batch(&self) -> bool {
            self.store.supports_pending_insert_batch()
        }

        async fn insert_pending_batch_if_missing(
            &self,
            rows: &[(PendingInboundKey<'_>, &PendingInboundPayload)],
            max_bytes: usize,
        ) -> Result<PendingInboundMutation> {
            let sealed = rows
                .iter()
                .map(|(key, content)| Ok((*key, self.seal_pending(key, content, max_bytes)?)))
                .collect::<Result<Vec<_>>>()?;
            let rows: Vec<_> = sealed.iter().map(|(key, sealed)| (*key, sealed)).collect();
            self.store
                .insert_pending_batch_if_missing(&rows, max_bytes + OVERHEAD)
                .await
        }

        async fn delete_pending_inbound_if(
            &self,
            key: PendingInboundKey<'_>,
            expected: PendingInboundRevision,
            max_bytes: usize,
            lease: PendingInboundLease,
        ) -> Result<PendingInboundMutation> {
            let expected = self
                .stored_revision(key, expected, max_bytes, lease.clone())
                .await?;
            self.store
                .delete_pending_inbound_if(key, expected, max_bytes + OVERHEAD, lease)
                .await
        }

        async fn delete_pending_inbound_batch_if(
            &self,
            rows: &[(PendingInboundKey<'_>, PendingInboundRevision)],
            max_bytes: usize,
            lease: PendingInboundLease,
        ) -> Result<Option<PendingInboundMutation>> {
            let mut stored = Vec::with_capacity(rows.len());
            for (key, expected) in rows {
                let revision = self
                    .stored_revision(*key, *expected, max_bytes, lease.clone())
                    .await?;
                stored.push((*key, revision));
            }
            self.store
                .delete_pending_inbound_batch_if(&stored, max_bytes + OVERHEAD, lease)
                .await
        }

        async fn store_pending_inbound_batch(&self, rows: &[PendingInboundRow<'_>]) -> Result<()> {
            let sealed: Vec<_> = rows
                .iter()
                .map(|row| self.seal(PENDING, &[row.chat, row.sender, row.id], row.message))
                .collect();
            let rows: Vec<_> = rows
                .iter()
                .zip(&sealed)
                .map(|(row, message)| PendingInboundRow { message, ..*row })
                .collect();
            self.store.store_pending_inbound_batch(&rows).await
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::session::Sessions;

    const TEXT: &[u8] = b"synthetic garden plan";
    const LIMIT: usize = 64;
    const KEY: PendingInboundKey<'_> = PendingInboundKey {
        chat: "120363000000000001@g.us",
        sender: "10000000002@s.whatsapp.net",
        id: "A1",
    };

    fn lease() -> PendingInboundLease {
        PendingInboundLease::new(Arc::new(()))
    }

    fn payload(content: &[u8]) -> PendingInboundPayload {
        PendingInboundPayload::new(Bytes::copy_from_slice(content), lease())
    }

    async fn pending(device: &DeviceData) -> Option<PendingInboundRecord> {
        let read = device.read_pending_inbound_bounded(KEY, LIMIT, lease());
        read.await.unwrap()
    }

    /// Every file in `folder`, one after the other.
    fn bytes(folder: &std::path::Path) -> Vec<u8> {
        let files = fs::read_dir(folder).unwrap();
        files
            .flat_map(|file| fs::read(file.unwrap().path()).unwrap())
            .collect()
    }

    fn contains(folder: &std::path::Path, text: &[u8]) -> bool {
        bytes(folder).windows(text.len()).any(|part| part == text)
    }

    #[tokio::test]
    async fn a_sent_message_is_kept_only_sealed() {
        let folder = tempfile::tempdir().unwrap();
        let sessions = Sessions::open(folder.path()).await.unwrap();
        let device = sessions.create().await.unwrap();
        device.store_sent_message("c", "A1", TEXT).await.unwrap();
        assert!(contains(folder.path(), b"sent_messages"));
        assert!(!contains(folder.path(), TEXT));
        let kept = device.get_sent_message("c", "A1").await.unwrap();
        assert_eq!(kept.as_deref(), Some(TEXT));
        let taken = device.take_sent_message("c", "A1").await.unwrap();
        assert_eq!(taken.as_deref(), Some(TEXT));
        assert_eq!(device.get_sent_message("c", "A1").await.unwrap(), None);
    }

    #[tokio::test]
    async fn a_waiting_message_is_kept_only_sealed_and_changes_only_by_its_revision() {
        use PendingInboundMutation::{Applied, Conflict};
        let folder = tempfile::tempdir().unwrap();
        let sessions = Sessions::open(folder.path()).await.unwrap();
        let device = sessions.create().await.unwrap();
        let replace = async |expected: PendingInboundRevision, content: &[u8]| {
            let change = device.replace_pending_inbound_if(KEY, expected, payload(content), LIMIT);
            change.await.unwrap()
        };
        let missing = PendingInboundRevision::missing();
        let first = PendingInboundRevision::for_bytes(TEXT);
        let second = PendingInboundRevision::for_bytes(b"two");

        assert_eq!(replace(missing, TEXT).await, Applied);
        assert!(!contains(folder.path(), TEXT));
        let record = pending(&device).await.unwrap();
        assert_eq!((record.bytes(), record.revision()), (TEXT, first));
        // The same change can be repeated.
        assert_eq!(replace(missing, TEXT).await, Applied);
        assert_eq!(replace(second, b"three").await, Conflict);
        assert_eq!(replace(first, b"two").await, Applied);
        assert_eq!(pending(&device).await.unwrap().bytes(), b"two");

        // In a group the client asks with the person, and the row can name one of their devices.
        let own = PendingInboundKey {
            sender: "10000000003:4@s.whatsapp.net",
            ..KEY
        };
        let stored = device.store_pending_inbound(own.chat, own.sender, own.id, TEXT);
        stored.await.unwrap();
        let asked = PendingInboundKey {
            sender: "10000000003@s.whatsapp.net",
            ..KEY
        };
        let found = device.read_pending_inbound_group_bounded(asked, LIMIT, lease());
        let (sender, record) = found.await.unwrap().unwrap();
        assert_eq!((sender.as_str(), record.bytes()), (own.sender, TEXT));

        let delete = async |expected| {
            let change = device.delete_pending_inbound_if(KEY, expected, LIMIT, lease());
            change.await.unwrap()
        };
        assert_eq!(delete(first).await, Conflict);
        assert_eq!(delete(second).await, Applied);
        assert!(pending(&device).await.is_none());
        assert_eq!(delete(second).await, Conflict);
    }

    #[tokio::test]
    async fn waiting_messages_are_stored_and_deleted_together() {
        use PendingInboundMutation::{Applied, Conflict};
        let folder = tempfile::tempdir().unwrap();
        let sessions = Sessions::open(folder.path()).await.unwrap();
        let device = sessions.create().await.unwrap();
        let other = PendingInboundKey { id: "A2", ..KEY };
        let (one, two) = (payload(TEXT), payload(b"two"));
        assert!(device.supports_pending_insert_batch());
        let rows = [(KEY, &one), (other, &two)];
        for _ in 0..2 {
            let stored = device.insert_pending_batch_if_missing(&rows, LIMIT);
            assert_eq!(stored.await.unwrap(), Applied);
        }
        assert!(!contains(folder.path(), TEXT));
        let different = [(KEY, &two)];
        let refused = device.insert_pending_batch_if_missing(&different, LIMIT);
        assert_eq!(refused.await.unwrap(), Conflict);
        assert_eq!(pending(&device).await.unwrap().bytes(), TEXT);

        let rows = [(KEY, one.revision()), (other, one.revision())];
        let deleted = device.delete_pending_inbound_batch_if(&rows, LIMIT, lease());
        assert_eq!(deleted.await.unwrap(), Some(Conflict));
        assert!(pending(&device).await.is_none());
        let kept = device.get_pending_inbound(other.chat, other.sender, other.id);
        assert_eq!(kept.await.unwrap().as_deref(), Some(&b"two"[..]));
        let rows = [(KEY, &one)];
        let stored = device.insert_pending_batch_if_missing(&rows, LIMIT);
        assert_eq!(stored.await.unwrap(), Applied);
        let rows = [(KEY, one.revision()), (other, two.revision())];
        let deleted = device.delete_pending_inbound_batch_if(&rows, LIMIT, lease());
        assert_eq!(deleted.await.unwrap(), Some(Applied));
    }

    #[tokio::test]
    async fn many_waiting_messages_are_stored_only_sealed() {
        let folder = tempfile::tempdir().unwrap();
        let sessions = Sessions::open(folder.path()).await.unwrap();
        let device = sessions.create().await.unwrap();
        let PendingInboundKey { chat, sender, id } = KEY;
        let row = PendingInboundRow {
            chat,
            sender,
            id,
            message: TEXT,
        };
        device.store_pending_inbound_batch(&[row]).await.unwrap();
        assert!(!contains(folder.path(), TEXT));
        assert_eq!(pending(&device).await.unwrap().bytes(), TEXT);
    }

    #[tokio::test]
    async fn the_limit_counts_the_content_and_not_the_seal() {
        let folder = tempfile::tempdir().unwrap();
        let sessions = Sessions::open(folder.path()).await.unwrap();
        let device = sessions.create().await.unwrap();
        let missing = PendingInboundRevision::missing();
        let long = payload(&[7; LIMIT + 1]);
        let refused = device.replace_pending_inbound_if(KEY, missing, long, LIMIT);
        assert!(refused.await.is_err());
        let largest = payload(&[7; LIMIT]);
        let stored = device.replace_pending_inbound_if(KEY, missing, largest, LIMIT);
        assert_eq!(stored.await.unwrap(), PendingInboundMutation::Applied);
        assert_eq!(pending(&device).await.unwrap().bytes(), [7; LIMIT]);
    }

    #[tokio::test]
    async fn content_without_its_key_is_deleted() {
        let folder = tempfile::tempdir().unwrap();
        let key = folder.path().join("content.key");
        let sessions = Sessions::open(folder.path()).await.unwrap();
        let device = sessions.create().await.unwrap();
        sessions.keep("n1", &device).await.unwrap();
        device.store_sent_message("c", "A1", TEXT).await.unwrap();
        drop((device, sessions));

        let sessions = Sessions::open(folder.path()).await.unwrap();
        let device = sessions.find("n1").await.unwrap().unwrap();
        let kept = device.get_sent_message("c", "A1").await.unwrap();
        assert_eq!(kept.as_deref(), Some(TEXT));
        drop((device, sessions));

        // Another key, then none.
        for other in [Some([7; 32]), None] {
            match other {
                Some(other) => fs::write(&key, other).unwrap(),
                None => fs::remove_file(&key).unwrap(),
            }
            let sessions = Sessions::open(folder.path()).await.unwrap();
            let device = sessions.find("n1").await.unwrap().unwrap();
            assert_eq!(device.get_sent_message("c", "A1").await.unwrap(), None);
            assert_ne!(fs::read(&key).unwrap(), [7; 32]);
            device.store_sent_message("c", "A1", TEXT).await.unwrap();
        }
    }
}

//! The device keys and sessions of every linked number, in one private SQLite file. The content of a message
//! is in it only for a time, and only sealed.

use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{Error, ErrorKind};
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};

use diesel::prelude::*;
use diesel::sql_query;
use diesel::sql_types::{BigInt, Binary, Bool, Integer, Nullable, Text};
use tokio::runtime::{Handle, RuntimeFlavor};
use tokio::task::block_in_place;
use whatsapp_rust::store::traits::MsgSecretStore as _;
use whatsapp_rust::store::{SqliteDatabase, SqliteDatabaseConfig};
use whatsapp_rust::wacore::store::error::{Result, StoreError};
use whatsapp_rust::{HistorySyncKey, Jid};

use crate::device::DeviceData;
use crate::kept::Kept;
use crate::media::References;
use crate::seal::{Place, Seal};

/// The numbers whose link is complete. The other tables belong to the client.
const NUMBERS: &str = "CREATE TABLE IF NOT EXISTS seira_numbers (
    number TEXT PRIMARY KEY NOT NULL,
    device_id INTEGER NOT NULL UNIQUE
) STRICT";

/// The parts of the history that the phone offered and the server has not stored. WhatsApp sends such an
/// offer once.
const HISTORY: &str = "CREATE TABLE IF NOT EXISTS seira_history (
    device_id INTEGER NOT NULL,
    chat TEXT NOT NULL,
    sender TEXT NOT NULL,
    id TEXT NOT NULL,
    offer BLOB NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (device_id, chat, sender, id)
) STRICT";

/// How many times the helper tries to store one part of the history again. WhatsApp deletes the file of a part after
/// some time, and then no try can work.
const HISTORY_TRIES: i32 = 10;

/// The sealed messages that WhatsApp has a confirmation of and the server has not stored. A higher `place`
/// came later, and no place is used twice.
const KEPT: &str = "CREATE TABLE IF NOT EXISTS seira_kept (
    place INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id INTEGER NOT NULL,
    message BLOB NOT NULL,
    kept_at INTEGER NOT NULL DEFAULT (unixepoch()),
    tries INTEGER NOT NULL DEFAULT 0
) STRICT";

const KEPT_OF_DEVICE: &str =
    "CREATE INDEX IF NOT EXISTS seira_kept_device ON seira_kept (device_id)";

/// The sealed notices of the messages that somebody can still send in a readable form. No place is used
/// twice.
const AWAITED: &str = "CREATE TABLE IF NOT EXISTS seira_awaited (
    place INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id INTEGER NOT NULL,
    sender TEXT NOT NULL,
    id TEXT NOT NULL,
    notice BLOB NOT NULL,
    UNIQUE (device_id, id, sender)
) STRICT";

/// A kept message is overdue only after both: so many tries, and so many seconds. One that the server can
/// never store must not break the connection for ever. A bad connection can use up the tries in minutes.
const KEPT_TRIES: i32 = 10;
const KEPT_SECONDS: i32 = 24 * 60 * 60;

/// How many messages of one device can be kept. Others can send them without an end while the server stores
/// nothing.
const KEPT_LIMIT: i32 = 10_000;

/// How long [`Sessions::keep_message`] waits for another writer.
const KEEP_WAIT: &str = "PRAGMA busy_timeout = 5000";

#[derive(QueryableByName)]
struct Linked {
    #[diesel(sql_type = Text)]
    number: String,
    #[diesel(sql_type = Integer)]
    device_id: i32,
}

#[derive(QueryableByName)]
struct Key {
    #[diesel(sql_type = Text)]
    chat: String,
    #[diesel(sql_type = Text)]
    sender: String,
    #[diesel(sql_type = Text)]
    id: String,
}

#[derive(QueryableByName)]
struct KeptPlace {
    #[diesel(sql_type = BigInt)]
    place: i64,
}

#[derive(QueryableByName)]
struct KeptMessage {
    #[diesel(sql_type = Binary)]
    message: Vec<u8>,
    #[diesel(sql_type = Bool)]
    overdue: bool,
}

/// One try to give a kept message to the server.
pub struct Attempt {
    pub kept: Kept,
    /// It has had all its tries, and its time.
    pub overdue: bool,
}

#[derive(QueryableByName)]
struct Offer {
    #[diesel(sql_type = Binary)]
    offer: Vec<u8>,
}

/// A value that only the right `content.key` opens.
const CHECK: &str = "CREATE TABLE IF NOT EXISTS seira_check (
    id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
    sealed BLOB NOT NULL
) STRICT";
const CHECK_PLACE: Place<'_> = Place {
    table: "seira_check",
    device_id: 0,
    row: &[],
};

#[derive(QueryableByName)]
struct Check {
    #[diesel(sql_type = Binary)]
    sealed: Vec<u8>,
}

/// Deletes the content that no key opens any more.
const UNREADABLE: [&str; 5] = [
    "DELETE FROM pending_inbound_messages",
    "DELETE FROM sent_messages",
    "DELETE FROM seira_history",
    "DELETE FROM seira_kept",
    "DELETE FROM seira_awaited",
];

pub struct Sessions {
    database: SqliteDatabase,
    seal: Arc<Seal>,
    /// For [`Sessions::keep_message`], which cannot wait for the connections of `database`.
    keeper: Mutex<SqliteConnection>,
}

impl Sessions {
    /// Opens `session.db` in `folder`, and deletes the keys of links that never completed.
    pub async fn open(folder: &Path) -> Result<Self> {
        let file = folder.join("session.db");
        make_private(folder, &file)?;
        let url = file
            .to_str()
            .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "the path is not UTF-8"))?;
        // Deleted keys must not stay readable in the free pages of the file.
        let config = SqliteDatabaseConfig::default().with_connection_init(|connection| {
            sql_query("PRAGMA secure_delete = ON").execute(connection)?;
            Ok(())
        });
        let database = SqliteDatabase::open(url, config).await?;
        write(&database, |connection| {
            sql_query(NUMBERS).execute(connection)?;
            sql_query(HISTORY).execute(connection)?;
            sql_query(KEPT).execute(connection)?;
            sql_query(KEPT_OF_DEVICE).execute(connection)?;
            sql_query(AWAITED).execute(connection)?;
            sql_query(CHECK).execute(connection)
        })
        .await?;
        let check = write(&database, |connection| {
            sql_query("SELECT sealed FROM seira_check")
                .get_result::<Check>(connection)
                .optional()
        })
        .await?;
        let fits = |seal: &Seal| {
            let check = check.as_ref();
            check.is_some_and(|check| seal.open(&CHECK_PLACE, &check.sealed).is_some())
        };
        let seal = match Seal::read(folder)?.filter(fits) {
            Some(seal) => seal,
            None => {
                // Before the new key, so that an end of the process between the two does not keep them.
                write(&database, |connection| {
                    for table in UNREADABLE {
                        sql_query(table).execute(connection)?;
                    }
                    Ok(())
                })
                .await?;
                let seal = Seal::create(folder)?;
                let sealed = seal.seal(&CHECK_PLACE, b"");
                write(&database, move |connection| {
                    sql_query("INSERT OR REPLACE INTO seira_check (id, sealed) VALUES (1, ?)")
                        .bind::<Binary, _>(sealed)
                        .execute(connection)
                })
                .await?;
                seal
            }
        };
        let mut keeper = SqliteConnection::establish(url)
            .map_err(|error| StoreError::Connection(Box::new(error)))?;
        // The client confirms a kept message at once, so the message must survive a power cut.
        for setting in [KEEP_WAIT, "PRAGMA synchronous = FULL"] {
            sql_query(setting)
                .execute(&mut keeper)
                .map_err(database_error)?;
        }
        let sessions = Self {
            database,
            seal: Arc::new(seal),
            keeper: Mutex::new(keeper),
        };
        sessions.delete_incomplete_links().await?;
        // The process can end between a deletion and its checkpoint.
        sessions.empty_log().await?;
        Ok(sessions)
    }

    /// Makes the keys of a new device. They belong to no number until [`Sessions::keep`].
    pub async fn create(&self) -> Result<DeviceData> {
        let store = self.database.create_device().await?;
        Ok(DeviceData::new(store, Arc::clone(&self.seal)))
    }

    pub fn references(&self, number: &str) -> References {
        References::new(Arc::clone(&self.seal), number.to_owned())
    }

    fn device(&self, device_id: i32) -> DeviceData {
        DeviceData::new(self.database.store(device_id), Arc::clone(&self.seal))
    }

    pub async fn find(&self, number: &str) -> Result<Option<DeviceData>> {
        let number = number.to_owned();
        let linked = self
            .read(move |connection| {
                sql_query("SELECT number, device_id FROM seira_numbers WHERE number = ?")
                    .bind::<Text, _>(number)
                    .get_result::<Linked>(connection)
                    .optional()
            })
            .await?;
        Ok(linked.map(|linked| self.device(linked.device_id)))
    }

    /// Every linked number with its device.
    pub async fn linked(&self) -> Result<Vec<(String, DeviceData)>> {
        let linked = self.numbers().await?.into_iter();
        Ok(linked
            .map(|linked| (linked.number, self.device(linked.device_id)))
            .collect())
    }

    async fn numbers(&self) -> Result<Vec<Linked>> {
        self.read(|connection| {
            sql_query("SELECT number, device_id FROM seira_numbers").load(connection)
        })
        .await
    }

    /// Keeps the offer of one part of the history until [`Sessions::release`]. The same offer can come
    /// again, but not another one with the same key.
    pub async fn retain(&self, device_id: i32, key: &HistorySyncKey, offer: &[u8]) -> Result<()> {
        // An offer can hold messages.
        let offer = self.seal.seal(&place(device_id, &history_row(key)), offer);
        let key = key.clone();
        let kept = self
            .write(move |connection| {
                sql_query(
                    "INSERT INTO seira_history (device_id, chat, sender, id, offer)
                     VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT DO UPDATE SET tries = tries WHERE offer = excluded.offer",
                )
                .bind::<Integer, _>(device_id)
                .bind::<Text, _>(key.chat)
                .bind::<Text, _>(key.sender)
                .bind::<Text, _>(key.id)
                .bind::<Binary, _>(offer)
                .execute(connection)
            })
            .await?;
        if kept == 0 {
            let other = Error::new(ErrorKind::AlreadyExists, "another offer has this key");
            return Err(StoreError::Database(Box::new(other)));
        }
        Ok(())
    }

    /// Deletes an offer whose messages are stored, or can never be.
    pub async fn release(&self, device_id: i32, key: &HistorySyncKey) -> Result<()> {
        let key = key.clone();
        self.write(move |connection| {
            sql_query(
                "DELETE FROM seira_history
                 WHERE device_id = ? AND chat = ? AND sender = ? AND id = ?",
            )
            .bind::<Integer, _>(device_id)
            .bind::<Text, _>(key.chat)
            .bind::<Text, _>(key.sender)
            .bind::<Text, _>(key.id)
            .execute(connection)
        })
        .await?;
        self.empty_log().await
    }

    /// The keys of the offers of a device that are still to be stored.
    pub async fn retained(&self, device_id: i32) -> Result<Vec<HistorySyncKey>> {
        let keys: Vec<Key> = self
            .read(move |connection| {
                sql_query(
                    "SELECT chat, sender, id FROM seira_history WHERE device_id = ? ORDER BY rowid",
                )
                .bind::<Integer, _>(device_id)
                .load(connection)
            })
            .await?;
        let keys = keys.into_iter();
        Ok(keys
            .map(|key| HistorySyncKey::new(key.chat, key.sender, key.id))
            .collect())
    }

    /// Counts a try of one offer and returns the offer. An offer that has had all its tries is deleted, and
    /// then this returns `None`.
    pub async fn begin_try(&self, device_id: i32, key: &HistorySyncKey) -> Result<Option<Vec<u8>>> {
        let wanted = key.clone();
        let offers: Vec<Offer> = self
            .write(move |connection| {
                sql_query(
                    "UPDATE seira_history SET tries = tries + 1
                     WHERE device_id = ? AND chat = ? AND sender = ? AND id = ? AND tries < ?
                     RETURNING offer",
                )
                .bind::<Integer, _>(device_id)
                .bind::<Text, _>(wanted.chat)
                .bind::<Text, _>(wanted.sender)
                .bind::<Text, _>(wanted.id)
                .bind::<Integer, _>(HISTORY_TRIES)
                .load(connection)
            })
            .await?;
        let offer = offers.into_iter().next().map(|offer| offer.offer);
        let Some(sealed) = offer else {
            self.release(device_id, key).await?;
            return Ok(None);
        };
        let offer = self
            .seal
            .open(&place(device_id, &history_row(key)), &sealed);
        let unreadable = || StoreError::Validation("sealed offer does not open".into());
        offer.map(Some).ok_or_else(unreadable)
    }

    /// Keeps a message until [`Sessions::release_message`]. It is in the file when this returns, so the
    /// caller can be a part of the client that does not wait. It fails when too many are kept.
    pub fn keep_message(&self, device_id: i32, message: &[u8]) -> Result<()> {
        let sealed = self.seal.seal(&kept_place(device_id), message);
        self.insert(|keeper| {
            sql_query(
                "INSERT INTO seira_kept (device_id, message)
                 SELECT ?1, ?2 WHERE (SELECT COUNT(*) FROM seira_kept WHERE device_id = ?1) < ?3",
            )
            .bind::<Integer, _>(device_id)
            .bind::<Binary, _>(sealed)
            .bind::<Integer, _>(KEPT_LIMIT)
            .execute(keeper)
        })
    }

    /// Like [`Sessions::keep_message`], for the notice of a message that somebody can still send. It becomes
    /// a kept message with [`Sessions::stop_awaiting`].
    pub fn await_message(
        &self,
        device_id: i32,
        sender: &Jid,
        id: &str,
        notice: &[u8],
    ) -> Result<()> {
        let sealed = self.seal.seal(&kept_place(device_id), notice);
        self.insert(|keeper| {
            sql_query(
                "INSERT INTO seira_awaited (device_id, sender, id, notice)
                 SELECT ?1, ?2, ?3, ?4
                 WHERE (SELECT COUNT(*) FROM seira_awaited WHERE device_id = ?1) < ?5
                 ON CONFLICT DO UPDATE SET notice = notice",
            )
            .bind::<Integer, _>(device_id)
            .bind::<Text, _>(sender.to_non_ad_string())
            .bind::<Text, _>(id)
            .bind::<Binary, _>(sealed)
            .bind::<Integer, _>(KEPT_LIMIT)
            .execute(keeper)
        })
    }

    fn insert(
        &self,
        query: impl FnOnce(&mut SqliteConnection) -> QueryResult<usize>,
    ) -> Result<()> {
        let inserted = without_the_others(|| {
            let mut keeper = self.keeper.lock().unwrap_or_else(PoisonError::into_inner);
            query(&mut keeper).map_err(database_error)
        })?;
        if inserted == 0 {
            return Err(StoreError::Validation("too many messages are kept".into()));
        }
        Ok(())
    }

    /// The places of the notices that still wait. With an `id`, only those of messages with this id.
    pub async fn awaited(&self, device_id: i32, id: Option<&str>) -> Result<Vec<i64>> {
        let id = id.map(str::to_owned);
        let places: Vec<KeptPlace> = self
            .read(move |connection| {
                sql_query(
                    "SELECT place FROM seira_awaited
                     WHERE device_id = ?1 AND (?2 IS NULL OR id = ?2) ORDER BY place",
                )
                .bind::<Integer, _>(device_id)
                .bind::<Nullable<Text>, _>(id)
                .load(connection)
            })
            .await?;
        Ok(places.into_iter().map(|awaited| awaited.place).collect())
    }

    /// Nobody sends the message any more, so its notice becomes a kept message. It fails, and the notice still
    /// waits, when too many are kept.
    pub async fn stop_awaiting(&self, device_id: i32, place: i64) -> Result<()> {
        let moved = self
            .write(move |connection| {
                connection.immediate_transaction(|connection| {
                    // The notice was sealed for a row of this table.
                    let moved = sql_query(
                        "INSERT INTO seira_kept (device_id, message)
                         SELECT device_id, notice FROM seira_awaited
                         WHERE place = ?1 AND device_id = ?2
                             AND (SELECT COUNT(*) FROM seira_kept WHERE device_id = ?2) < ?3",
                    )
                    .bind::<BigInt, _>(place)
                    .bind::<Integer, _>(device_id)
                    .bind::<Integer, _>(KEPT_LIMIT)
                    .execute(connection)?;
                    if moved > 0 {
                        sql_query("DELETE FROM seira_awaited WHERE place = ? AND device_id = ?")
                            .bind::<BigInt, _>(place)
                            .bind::<Integer, _>(device_id)
                            .execute(connection)?;
                    }
                    Ok(moved)
                })
            })
            .await?;
        if moved == 0 {
            return Err(StoreError::Validation("the notice still waits".into()));
        }
        self.empty_log().await
    }

    /// Deletes the notice of a message that came after all. `senders` are the addresses of its author.
    pub async fn arrived(&self, device_id: i32, senders: [&Jid; 2], id: &str) -> Result<()> {
        // Almost no message has a notice, and a write would stop the other numbers for a moment.
        if self.awaited(device_id, Some(id)).await?.is_empty() {
            return Ok(());
        }
        let [sender, other] = senders.map(Jid::to_non_ad_string);
        let id = id.to_owned();
        self.write(move |connection| {
            sql_query(
                "DELETE FROM seira_awaited WHERE device_id = ? AND id = ? AND sender IN (?, ?)",
            )
            .bind::<Integer, _>(device_id)
            .bind::<Text, _>(id)
            .bind::<Text, _>(sender)
            .bind::<Text, _>(other)
            .execute(connection)
        })
        .await?;
        self.empty_log().await
    }

    /// The places of the kept messages of a device after `last`, in the order in which they came.
    pub async fn kept_messages(&self, device_id: i32, last: i64) -> Result<Vec<i64>> {
        let places: Vec<KeptPlace> = self
            .read(move |connection| {
                sql_query(
                    "SELECT place FROM seira_kept WHERE device_id = ? AND place > ? ORDER BY place",
                )
                .bind::<Integer, _>(device_id)
                .bind::<BigInt, _>(last)
                .load(connection)
            })
            .await?;
        Ok(places.into_iter().map(|kept| kept.place).collect())
    }

    /// Counts a try of one kept message and returns the message. One that nobody can read back is
    /// deleted, and then this returns `None`: no later try can read it, and it does not say which chat has it.
    pub async fn begin_message(&self, device_id: i32, place: i64) -> Result<Option<Attempt>> {
        let kept: Vec<KeptMessage> = self
            .write(move |connection| {
                // The clock of the computer can go back. A time in the future says nothing about the age.
                sql_query(
                    "UPDATE seira_kept SET tries = tries + 1 WHERE place = ? AND device_id = ?
                     RETURNING message,
                         tries > ? AND kept_at NOT BETWEEN unixepoch() - ? + 1 AND unixepoch() AS overdue",
                )
                .bind::<BigInt, _>(place)
                .bind::<Integer, _>(device_id)
                .bind::<Integer, _>(KEPT_TRIES)
                .bind::<Integer, _>(KEPT_SECONDS)
                .load(connection)
            })
            .await?;
        let Some(kept) = kept.into_iter().next() else {
            return Ok(None);
        };
        let message = self.seal.open(&kept_place(device_id), &kept.message);
        let Some(readable) = message.as_deref().and_then(Kept::read) else {
            self.release_message(device_id, place).await?;
            return Ok(None);
        };
        Ok(Some(Attempt {
            kept: readable,
            overdue: kept.overdue,
        }))
    }

    /// Deletes a kept message that is stored, or can never be.
    pub async fn release_message(&self, device_id: i32, place: i64) -> Result<()> {
        self.write(move |connection| {
            sql_query("DELETE FROM seira_kept WHERE place = ? AND device_id = ?")
                .bind::<BigInt, _>(place)
                .bind::<Integer, _>(device_id)
                .execute(connection)
        })
        .await?;
        self.empty_log().await
    }

    /// The secret that the client keeps of a poll. It opens the votes.
    pub async fn poll_secret(
        &self,
        device_id: i32,
        chat: &Jid,
        creator: &Jid,
        poll: &str,
    ) -> Result<Option<Vec<u8>>> {
        let (chat, creator) = (chat.to_non_ad_string(), creator.to_non_ad_string());
        let store = self.database.store(device_id);
        store.get_msg_secret(&chat, &creator, poll).await
    }

    /// Gives the number a device whose link is complete.
    pub async fn keep(&self, number: &str, device: &DeviceData) -> Result<()> {
        let (number, device_id) = (number.to_owned(), device.device_id());
        self.write(move |connection| {
            sql_query("INSERT INTO seira_numbers (number, device_id) VALUES (?, ?)")
                .bind::<Text, _>(number)
                .bind::<Integer, _>(device_id)
                .execute(connection)
        })
        .await?;
        Ok(())
    }

    /// Unlinks the number of a device. The next `open` deletes a device without a number.
    pub async fn forget(&self, device_id: i32) -> Result<()> {
        self.write(move |connection| {
            sql_query("DELETE FROM seira_numbers WHERE device_id = ?")
                .bind::<Integer, _>(device_id)
                .execute(connection)
        })
        .await?;
        Ok(())
    }

    /// Deletes a device without a number, and its keys. No client may use it any more.
    pub async fn remove(&self, device_id: i32) -> Result<()> {
        // The device goes last: while it is there, the next `open` completes a removal that did not end.
        self.write(move |connection| {
            sql_query("DELETE FROM seira_history WHERE device_id = ?")
                .bind::<Integer, _>(device_id)
                .execute(connection)?;
            for table in ["seira_kept", "seira_awaited"] {
                sql_query(format!("DELETE FROM {table} WHERE device_id = ?"))
                    .bind::<Integer, _>(device_id)
                    .execute(connection)?;
            }
            Ok(())
        })
        .await?;
        self.database.remove_device(device_id).await?;
        self.empty_log().await
    }

    /// The write-ahead log holds deleted keys until this. A reader can prevent it, and then the next
    /// deletion or the next `open` does it.
    async fn empty_log(&self) -> Result<()> {
        self.write(|connection| sql_query("PRAGMA wal_checkpoint(TRUNCATE)").execute(connection))
            .await?;
        Ok(())
    }

    async fn delete_incomplete_links(&self) -> Result<()> {
        let kept = self.numbers().await?;
        for device in self.database.list_devices().await? {
            if !kept.iter().any(|linked| linked.device_id == device.id) {
                self.remove(device.id).await?;
            }
        }
        Ok(())
    }

    async fn read<T: Send + 'static>(
        &self,
        query: impl FnOnce(&mut SqliteConnection) -> QueryResult<T> + Send + 'static,
    ) -> Result<T> {
        let shared = self.database.shared();
        shared
            .read(move |connection| query(connection).map_err(database_error))
            .await
    }

    async fn write<T: Send + 'static>(
        &self,
        query: impl FnOnce(&mut SqliteConnection) -> QueryResult<T> + Send + 'static,
    ) -> Result<T> {
        write(&self.database, query).await
    }
}

/// Runs something that blocks its thread. The other tasks of the thread go on elsewhere, when the runtime has
/// more than one thread.
fn without_the_others<T>(block: impl FnOnce() -> T) -> T {
    let flavor = Handle::try_current().map(|runtime| runtime.runtime_flavor());
    if matches!(flavor, Ok(RuntimeFlavor::MultiThread)) {
        block_in_place(block)
    } else {
        block()
    }
}

async fn write<T: Send + 'static>(
    database: &SqliteDatabase,
    query: impl FnOnce(&mut SqliteConnection) -> QueryResult<T> + Send + 'static,
) -> Result<T> {
    let shared = database.shared();
    shared
        .run(move |connection| query(connection).map_err(database_error))
        .await
}

fn history_row(key: &HistorySyncKey) -> [&str; 3] {
    [&key.chat, &key.sender, &key.id]
}

fn place<'a>(device_id: i32, row: &'a [&'a str]) -> Place<'a> {
    Place {
        table: "seira_history",
        device_id,
        row,
    }
}

fn kept_place(device_id: i32) -> Place<'static> {
    Place {
        table: "seira_kept",
        device_id,
        row: &[],
    }
}

fn database_error(error: diesel::result::Error) -> StoreError {
    StoreError::Database(Box::new(error))
}

/// Makes the folder and the file for the owner only. SQLite gives its side files the mode of the file.
fn make_private(folder: &Path, file: &Path) -> std::io::Result<()> {
    let mut builder = DirBuilder::new();
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        builder.mode(0o700);
        options.mode(0o600);
    }
    builder.recursive(true).create(folder)?;
    if !fs::symlink_metadata(folder)?.is_dir() {
        return Err(is_link());
    }
    // The folder goes first, so that nobody else can replace the file after its check.
    #[cfg(unix)]
    owner_only(folder, 0o700)?;
    match options.write(true).create_new(true).open(file) {
        Err(error) if error.kind() != ErrorKind::AlreadyExists => return Err(error),
        _ => {}
    }
    if !fs::symlink_metadata(file)?.is_file() {
        return Err(is_link());
    }
    #[cfg(unix)]
    owner_only(file, 0o600)?;
    Ok(())
}

fn is_link() -> Error {
    Error::new(ErrorKind::InvalidInput, "the session store is a link")
}

#[cfg(unix)]
pub(crate) fn owner_only(path: &Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use diesel::connection::SimpleConnection;
    use whatsapp_rust::Timestamp;
    use whatsapp_rust::types::message::MessageInfo;

    use super::*;
    use crate::kept::notice_of;

    const ANN: &str = "10000000002@s.whatsapp.net";

    #[derive(QueryableByName)]
    struct Setting {
        #[diesel(sql_type = Integer)]
        synchronous: i32,
    }

    #[derive(QueryableByName)]
    struct Plan {
        #[diesel(sql_type = Text)]
        detail: String,
    }

    fn ann() -> Jid {
        ANN.parse().unwrap()
    }

    fn notice(id: &str) -> Vec<u8> {
        let mut info = MessageInfo::default();
        info.source.chat = ann();
        info.source.sender = ann();
        info.id = id.into();
        info.timestamp = Timestamp::from_millis(1_700_000_000_123).unwrap();
        notice_of(&info).unwrap()
    }

    fn id(attempt: Option<Attempt>) -> Option<String> {
        attempt.map(|attempt| match attempt.kept {
            Kept::Notice(info) => info.id.to_string(),
            Kept::Message(_) => panic!("not a notice"),
        })
    }

    fn store(folder: &Path) -> SqliteConnection {
        let file = folder.join("session.db");
        SqliteConnection::establish(file.to_str().unwrap()).unwrap()
    }

    #[tokio::test]
    async fn a_kept_message_belongs_to_one_device_and_to_one_key() {
        let folder = tempfile::tempdir().unwrap();
        let sessions = Sessions::open(folder.path()).await.unwrap();
        let mut devices = Vec::new();
        for number in ["n1", "n2"] {
            let device = sessions.create().await.unwrap();
            let device_id = device.device_id();
            sessions.keep(number, &device).await.unwrap();
            sessions.keep_message(device_id, &notice(number)).unwrap();
            sessions
                .await_message(device_id, &ann(), "U1", &notice("U1"))
                .unwrap();
            devices.push(device_id);
        }
        let (one, two) = (devices[0], devices[1]);
        let first = sessions.kept_messages(one, 0).await.unwrap();
        let second = sessions.kept_messages(two, 0).await.unwrap();
        assert_eq!((first.len(), second.len()), (1, 1));
        assert_ne!(first, second);
        let awaited = sessions.awaited(two, None).await.unwrap();
        assert_eq!(awaited.len(), 1);

        // The place of the other device gives nothing and changes nothing.
        assert!(
            sessions
                .begin_message(one, second[0])
                .await
                .unwrap()
                .is_none()
        );
        assert!(sessions.stop_awaiting(one, awaited[0]).await.is_err());
        assert_eq!(sessions.kept_messages(one, 0).await.unwrap(), first);
        let message = sessions.begin_message(two, second[0]).await.unwrap();
        assert_eq!(id(message).as_deref(), Some("n2"));
        sessions.remove(one).await.unwrap();
        assert!(sessions.kept_messages(one, 0).await.unwrap().is_empty());
        assert!(sessions.awaited(one, None).await.unwrap().is_empty());
        assert_eq!(sessions.kept_messages(two, 0).await.unwrap(), second);
        assert_eq!(sessions.awaited(two, None).await.unwrap(), awaited);

        std::fs::remove_file(folder.path().join("content.key")).unwrap();
        drop(sessions);
        let sessions = Sessions::open(folder.path()).await.unwrap();
        assert!(sessions.kept_messages(two, 0).await.unwrap().is_empty());
        assert!(sessions.awaited(two, None).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_message_is_kept_through_a_power_cut_and_only_up_to_the_limit() {
        let folder = tempfile::tempdir().unwrap();
        let sessions = Sessions::open(folder.path()).await.unwrap();
        {
            let mut keeper = sessions.keeper.lock().unwrap();
            let setting = sql_query("PRAGMA synchronous").get_result::<Setting>(&mut *keeper);
            assert_eq!(setting.unwrap().synchronous, 2);
            for fill in [
                "INSERT INTO seira_kept (device_id, message) SELECT 1, x'00' FROM n",
                "INSERT INTO seira_awaited (device_id, sender, id, notice)
                 SELECT 1, 'ann', n, x'00' FROM n",
            ] {
                let numbers = "WITH RECURSIVE n(n) AS
                    (SELECT 1 UNION ALL SELECT n + 1 FROM n WHERE n < ?)";
                sql_query(format!("{numbers} {fill}"))
                    .bind::<Integer, _>(KEPT_LIMIT)
                    .execute(&mut *keeper)
                    .unwrap();
            }
        }
        for (device_id, fits) in [(1, false), (2, true)] {
            let kept = sessions.keep_message(device_id, &notice("U1"));
            assert_eq!(kept.is_ok(), fits);
            let awaited = sessions.await_message(device_id, &ann(), "U1", &notice("U1"));
            assert_eq!(awaited.is_ok(), fits);
            // A notice that finds no room still waits, and moves when there is room.
            let place = sessions.awaited(device_id, None).await.unwrap()[0];
            let moved = sessions.stop_awaiting(device_id, place).await;
            assert_eq!(moved.is_ok(), fits);
            let awaited = sessions.awaited(device_id, None).await.unwrap();
            assert_eq!(awaited.contains(&place), !fits);
        }
        let kept = sessions.kept_messages(1, 0).await.unwrap();
        assert_eq!(kept.len(), KEPT_LIMIT as usize);
        sessions.release_message(1, kept[0]).await.unwrap();
        let place = sessions.awaited(1, None).await.unwrap()[0];
        sessions.stop_awaiting(1, place).await.unwrap();
        let kept = sessions.kept_messages(1, 0).await.unwrap();
        assert_eq!(kept.len(), KEPT_LIMIT as usize);
    }

    #[tokio::test]
    async fn a_store_of_an_earlier_version_keeps_its_messages_and_gets_the_index() {
        let folder = tempfile::tempdir().unwrap();
        let sessions = Sessions::open(folder.path()).await.unwrap();
        sessions.keep_message(1, &notice("U1")).unwrap();
        drop(sessions);
        store(folder.path())
            .batch_execute("DROP INDEX seira_kept_device; DROP TABLE seira_awaited")
            .unwrap();

        let sessions = Sessions::open(folder.path()).await.unwrap();
        let places = sessions.kept_messages(1, 0).await.unwrap();
        let message = sessions.begin_message(1, places[0]).await.unwrap();
        assert_eq!(id(message).as_deref(), Some("U1"));
        let plan =
            sql_query("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM seira_kept WHERE device_id = 1")
                .get_result::<Plan>(&mut store(folder.path()))
                .unwrap();
        assert!(plan.detail.contains("seira_kept_device"), "{}", plan.detail);
    }

    #[tokio::test]
    async fn a_message_is_overdue_after_its_tries_and_a_day_whatever_the_clock_says() {
        let folder = tempfile::tempdir().unwrap();
        let sessions = Sessions::open(folder.path()).await.unwrap();
        for (tries, kept_at, overdue) in [
            (KEPT_TRIES, "unixepoch() - 90000", true),
            (KEPT_TRIES, "unixepoch() - 3600", false),
            (KEPT_TRIES, "unixepoch() + 90000", true),
            (KEPT_TRIES - 1, "unixepoch() - 90000", false),
            (KEPT_TRIES - 1, "unixepoch() + 90000", false),
        ] {
            sessions.keep_message(1, &notice("U1")).unwrap();
            let place = sessions.kept_messages(1, 0).await.unwrap()[0];
            store(folder.path())
                .batch_execute(&format!(
                    "UPDATE seira_kept SET tries = {tries}, kept_at = {kept_at}"
                ))
                .unwrap();
            let attempt = sessions.begin_message(1, place).await.unwrap().unwrap();
            assert_eq!(attempt.overdue, overdue, "{tries} tries, {kept_at}");
            sessions.release_message(1, place).await.unwrap();
        }
    }

    #[tokio::test]
    async fn a_message_that_nobody_can_read_back_is_deleted_and_the_next_one_stays() {
        let folder = tempfile::tempdir().unwrap();
        let sessions = Sessions::open(folder.path()).await.unwrap();
        for message in [b"{}".to_vec(), notice("U1"), notice("U2")] {
            sessions.keep_message(1, &message).unwrap();
        }
        let places = sessions.kept_messages(1, 0).await.unwrap();
        // The seal of this one does not open.
        store(folder.path())
            .batch_execute("UPDATE seira_kept SET message = x'00' WHERE place = 2")
            .unwrap();
        for place in &places[..2] {
            assert!(sessions.begin_message(1, *place).await.unwrap().is_none());
        }
        assert_eq!(sessions.kept_messages(1, 0).await.unwrap(), places[2..]);
        let message = sessions.begin_message(1, places[2]).await.unwrap();
        assert_eq!(id(message).as_deref(), Some("U2"));
    }

    #[tokio::test]
    async fn a_removal_that_fails_leaves_the_device_for_the_next_start_and_no_message() {
        let folder = tempfile::tempdir().unwrap();
        let sessions = Sessions::open(folder.path()).await.unwrap();
        let device_id = sessions.create().await.unwrap().device_id();
        let key = HistorySyncKey::new("chat", "sender", "H1");
        sessions.retain(device_id, &key, b"offer").await.unwrap();
        sessions.keep_message(device_id, &notice("U1")).unwrap();
        sessions
            .await_message(device_id, &ann(), "U2", &notice("U2"))
            .unwrap();
        store(folder.path())
            .batch_execute(
                "CREATE TRIGGER stop BEFORE DELETE ON device
                 BEGIN SELECT RAISE(ABORT, 'stop'); END",
            )
            .unwrap();
        assert!(sessions.remove(device_id).await.is_err());
        assert!(sessions.retained(device_id).await.unwrap().is_empty());
        let kept = sessions.kept_messages(device_id, 0).await.unwrap();
        assert!(kept.is_empty());
        let awaited = sessions.awaited(device_id, None).await.unwrap();
        assert!(awaited.is_empty());
        assert_eq!(sessions.database.list_devices().await.unwrap().len(), 1);

        drop(sessions);
        store(folder.path())
            .batch_execute("DROP TRIGGER stop")
            .unwrap();
        let sessions = Sessions::open(folder.path()).await.unwrap();
        assert!(sessions.database.list_devices().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn only_the_author_of_a_message_ends_the_wait_for_it() {
        let folder = tempfile::tempdir().unwrap();
        let sessions = Sessions::open(folder.path()).await.unwrap();
        let ben: Jid = "10000000003@s.whatsapp.net".parse().unwrap();
        let lid: Jid = "20000000002:3@lid".parse().unwrap();
        for sender in [&ann(), &ben, &ann()] {
            sessions
                .await_message(1, sender, "U1", &notice("U1"))
                .unwrap();
        }
        let both = sessions.awaited(1, Some("U1")).await.unwrap();
        assert_eq!(both.len(), 2);
        sessions.arrived(1, [&ann(), &ann()], "U2").await.unwrap();
        sessions.arrived(1, [&lid, &lid], "U1").await.unwrap();
        assert_eq!(sessions.awaited(1, None).await.unwrap(), both);
        sessions.arrived(1, [&lid, &ann()], "U1").await.unwrap();
        assert_eq!(sessions.awaited(1, None).await.unwrap(), both[1..]);
    }

    /// Three numbers wait for the store on a runtime with two threads, like the one of the process.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_store_that_is_in_use_does_not_stop_the_other_numbers() {
        const IN_USE: Duration = Duration::from_secs(2);
        let folder = tempfile::tempdir().unwrap();
        let sessions = Arc::new(Sessions::open(folder.path()).await.unwrap());
        let mut other = store(folder.path());
        other.batch_execute("BEGIN IMMEDIATE").unwrap();
        let numbers: Vec<_> = (1..=3)
            .map(|device_id| {
                let sessions = Arc::clone(&sessions);
                tokio::spawn(async move { sessions.keep_message(device_id, &notice("U1")) })
            })
            .collect();
        let another = tokio::spawn(async move {
            let (start, mut longest) = (Instant::now(), Duration::ZERO);
            while start.elapsed() < IN_USE {
                let before = Instant::now();
                tokio::time::sleep(Duration::from_millis(5)).await;
                longest = longest.max(before.elapsed());
            }
            longest
        });
        // This thread is not one of the two.
        std::thread::sleep(IN_USE + Duration::from_millis(500));
        other.batch_execute("ROLLBACK").unwrap();
        let longest = another.await.unwrap();
        println!("the longest pause of another task: {longest:?}");
        assert!(longest < IN_USE / 2, "{longest:?}");
        for kept in numbers {
            assert!(kept.await.unwrap().is_ok());
        }
    }
}

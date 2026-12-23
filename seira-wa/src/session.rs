//! The device keys and sessions of every linked number, in one private SQLite file.

use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{Error, ErrorKind};
use std::path::Path;

use diesel::prelude::*;
use diesel::sql_query;
use diesel::sql_types::{Integer, Text};
use whatsapp_rust::store::{SqliteDatabase, SqliteDatabaseConfig, SqliteStore};
use whatsapp_rust::wacore::store::error::{Result, StoreError};

/// The numbers whose link is complete. The other tables belong to the client.
const NUMBERS: &str = "CREATE TABLE IF NOT EXISTS seira_numbers (
    number TEXT PRIMARY KEY NOT NULL,
    device_id INTEGER NOT NULL UNIQUE
) STRICT";

#[derive(QueryableByName)]
struct Linked {
    #[diesel(sql_type = Integer)]
    device_id: i32,
}

pub struct Sessions {
    database: SqliteDatabase,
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
        let sessions = Self {
            database: SqliteDatabase::open(url, config).await?,
        };
        sessions
            .write(|connection| sql_query(NUMBERS).execute(connection))
            .await?;
        sessions.delete_incomplete_links().await?;
        // The process can end between a deletion and its checkpoint.
        sessions.empty_log().await?;
        Ok(sessions)
    }

    /// Makes the keys of a new device. They belong to no number until [`Sessions::keep`].
    pub async fn create(&self) -> Result<SqliteStore> {
        self.database.create_device().await
    }

    pub async fn find(&self, number: &str) -> Result<Option<SqliteStore>> {
        let number = number.to_owned();
        let linked = self
            .read(move |connection| {
                sql_query("SELECT device_id FROM seira_numbers WHERE number = ?")
                    .bind::<Text, _>(number)
                    .get_result::<Linked>(connection)
                    .optional()
            })
            .await?;
        Ok(linked.map(|linked| self.database.store(linked.device_id)))
    }

    /// Gives the number a device whose link is complete.
    pub async fn keep(&self, number: &str, device: &SqliteStore) -> Result<()> {
        let (number, device_id) = (number.to_owned(), device.device_id());
        self.write(move |connection| {
            sql_query("INSERT INTO seira_numbers (number, device_id) VALUES (?, ?)")
                .bind::<Text, _>(number)
                .bind::<Integer, _>(device_id)
                .execute(connection)
        })
        .await
    }

    /// Unlinks the number of a device. The next `open` deletes a device without a number.
    pub async fn forget(&self, device_id: i32) -> Result<()> {
        self.write(move |connection| {
            sql_query("DELETE FROM seira_numbers WHERE device_id = ?")
                .bind::<Integer, _>(device_id)
                .execute(connection)
        })
        .await
    }

    /// Deletes a device without a number, and its keys. No client may use it any more.
    pub async fn remove(&self, device_id: i32) -> Result<()> {
        self.database.remove_device(device_id).await?;
        self.empty_log().await
    }

    /// The write-ahead log holds deleted keys until this. A reader can prevent it, and then the next
    /// deletion or the next `open` does it.
    async fn empty_log(&self) -> Result<()> {
        self.write(|connection| sql_query("PRAGMA wal_checkpoint(TRUNCATE)").execute(connection))
            .await
    }

    async fn delete_incomplete_links(&self) -> Result<()> {
        let kept: Vec<Linked> = self
            .read(|connection| sql_query("SELECT device_id FROM seira_numbers").load(connection))
            .await?;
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

    async fn write(
        &self,
        query: impl FnOnce(&mut SqliteConnection) -> QueryResult<usize> + Send + 'static,
    ) -> Result<()> {
        let shared = self.database.shared();
        shared
            .run(move |connection| query(connection).map_err(database_error))
            .await?;
        Ok(())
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
fn owner_only(path: &Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
}

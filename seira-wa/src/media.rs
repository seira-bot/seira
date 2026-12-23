//! The files of messages: how one is named to the server, and how it is downloaded.

use std::fs::{File, OpenOptions};
use std::io::{Error, Result as IoResult, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use whatsapp_rust::Client;
use whatsapp_rust::download::{
    ClientDownloadError, DownloadLimits, DownloadParams, DownloadPolicyError, DownloadWriter,
    MediaType,
};

use crate::backend::BackendError;
use crate::seal::{Place, Seal};

/// The largest file that is downloaded: `WA_MAX_DOWNLOAD_BYTES` in `shared/whatsapp-wire.ts`.
pub const MAX_DOWNLOAD_BYTES: u64 = 16 << 20;
/// What all tries for one file may read together. WhatsApp names more than one host for a file.
const MAX_TRAFFIC_BYTES: u64 = 4 * MAX_DOWNLOAD_BYTES;
/// The longest `ref` of the wire contract.
const MAX_REFERENCE: usize = 2048;

const VERSION: u8 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileKind {
    Image = 1,
    Video = 2,
    Audio = 3,
    Document = 4,
    Sticker = 5,
}

impl FileKind {
    const ALL: [Self; 5] = [
        Self::Image,
        Self::Video,
        Self::Audio,
        Self::Document,
        Self::Sticker,
    ];

    fn media_type(self) -> MediaType {
        match self {
            Self::Image => MediaType::Image,
            Self::Video => MediaType::Video,
            Self::Audio => MediaType::Audio,
            Self::Document => MediaType::Document,
            Self::Sticker => MediaType::Sticker,
        }
    }
}

/// Where WhatsApp keeps the file of a message, and what opens it.
#[derive(Clone, PartialEq, Eq)]
pub struct RemoteFile {
    pub kind: FileKind,
    /// A path on a host that WhatsApp names at the time of the download.
    pub path: String,
    pub size: u64,
    pub sha256: [u8; 32],
    /// Absent for the file of a channel post, which is not encrypted.
    pub lock: Option<Lock>,
}

#[derive(Clone, PartialEq, Eq)]
pub struct Lock {
    pub key: [u8; 32],
    /// The SHA-256 of the encrypted file.
    pub sha256: [u8; 32],
}

impl RemoteFile {
    fn to_bytes(&self) -> Vec<u8> {
        let mut bytes = vec![VERSION, self.kind as u8, self.lock.is_some().into()];
        bytes.extend(self.size.to_le_bytes());
        bytes.extend(self.sha256);
        if let Some(lock) = &self.lock {
            bytes.extend(lock.key);
            bytes.extend(lock.sha256);
        }
        bytes.extend(self.path.as_bytes());
        bytes
    }

    fn from_bytes(bytes: &[u8]) -> Option<Self> {
        let (&[VERSION, kind, locked], bytes) = bytes.split_first_chunk()? else {
            return None;
        };
        let (size, bytes) = bytes.split_first_chunk()?;
        let (sha256, mut bytes) = bytes.split_first_chunk()?;
        let lock = if locked == 1 {
            let (key, rest) = bytes.split_first_chunk()?;
            let (sha256, rest) = rest.split_first_chunk()?;
            bytes = rest;
            Some(Lock {
                key: *key,
                sha256: *sha256,
            })
        } else {
            None
        };
        Some(Self {
            kind: FileKind::ALL
                .into_iter()
                .find(|&known| known as u8 == kind)?,
            path: str::from_utf8(bytes).ok()?.to_owned(),
            size: u64::from_le_bytes(*size),
            sha256: *sha256,
            lock,
        })
    }

    fn parameters(&self) -> Result<DownloadParams, BackendError> {
        let kind = self.kind.media_type();
        let parameters = match &self.lock {
            Some(Lock { key, sha256 }) => {
                DownloadParams::encrypted(&*self.path, key, &self.sha256, sha256, self.size, kind)
            }
            None => DownloadParams::plaintext(&*self.path, &self.sha256, self.size, kind),
        };
        parameters.map_err(|_| BackendError::Invalid)
    }
}

/// Makes the handles that the server keeps for the files of one number.
///
/// A handle is sealed: the chats of the server, and a backup of them, hold no key and no address of a file. It
/// opens only for this number and in this folder.
pub struct References {
    seal: Arc<Seal>,
    number: String,
}

impl References {
    pub(crate) fn new(seal: Arc<Seal>, number: String) -> Self {
        Self { seal, number }
    }

    /// `None` when the handle would be too long for the wire contract.
    pub fn of(&self, file: &RemoteFile) -> Option<String> {
        let sealed = self.seal.seal(&place(&[&self.number]), &file.to_bytes());
        (sealed.len() * 2 <= MAX_REFERENCE)
            .then(|| sealed.iter().map(|byte| format!("{byte:02x}")).collect())
    }

    /// `None` when the handle is not one of [`References::of`] for this number.
    pub fn open(&self, reference: &str) -> Option<RemoteFile> {
        let (pairs, []) = reference.as_bytes().as_chunks::<2>() else {
            return None;
        };
        let digit = |byte: u8| char::from(byte).to_digit(16);
        let sealed: Option<Vec<u8>> = pairs
            .iter()
            .map(|&[high, low]| u8::try_from(digit(high)? * 16 + digit(low)?).ok())
            .collect();
        let opened = self.seal.open(&place(&[&self.number]), &sealed?)?;
        RemoteFile::from_bytes(&opened)
    }
}

fn place<'a>(number: &'a [&'a str; 1]) -> Place<'a> {
    Place {
        table: "media",
        // A number that is linked again gets another device and keeps its chats.
        device_id: 0,
        row: number,
    }
}

/// Downloads a file into `path`, which must exist. So the server decides who can read the file, and a server
/// that deleted it gets nothing back. After an error or a cancellation the file can hold anything.
pub async fn save(client: &Client, file: &RemoteFile, path: PathBuf) -> Result<(), BackendError> {
    if file.size > MAX_DOWNLOAD_BYTES {
        return Err(BackendError::TooLarge);
    }
    let parameters = file.parameters()?;
    let output = tokio::task::spawn_blocking(move || {
        // The open of a pipe would wait for a reader.
        let is_file = path.symlink_metadata()?.is_file();
        is_file
            .then(|| OpenOptions::new().write(true).open(path))
            .ok_or_else(|| Error::other("not a file"))?
    });
    let output = output
        .await
        .ok()
        .and_then(IoResult::ok)
        .ok_or(BackendError::Invalid)?;
    let too_large = Arc::new(AtomicBool::new(false));
    let output = Limited {
        file: output,
        at: 0,
        limit: MAX_DOWNLOAD_BYTES,
        too_large: Arc::clone(&too_large),
    };
    let limits = DownloadLimits::new(MAX_TRAFFIC_BYTES, MAX_TRAFFIC_BYTES);
    match client.download_to_writer(&parameters, output, limits).await {
        Ok(_) => Ok(()),
        Err(_) if too_large.load(Ordering::Relaxed) => Err(BackendError::TooLarge),
        Err(error) => Err(error.into()),
    }
}

/// Refuses the first byte past the limit, whatever the sender said about the size.
struct Limited {
    file: File,
    at: u64,
    limit: u64,
    too_large: Arc<AtomicBool>,
}

impl Write for Limited {
    fn write(&mut self, bytes: &[u8]) -> IoResult<usize> {
        if self.at + bytes.len() as u64 > self.limit {
            self.too_large.store(true, Ordering::Relaxed);
            return Err(Error::other("the file is too large"));
        }
        let written = self.file.write(bytes)?;
        self.at += written as u64;
        Ok(written)
    }

    fn flush(&mut self) -> IoResult<()> {
        self.file.flush()
    }
}

impl Seek for Limited {
    fn seek(&mut self, to: SeekFrom) -> IoResult<u64> {
        self.at = self.file.seek(to)?;
        Ok(self.at)
    }
}

impl DownloadWriter for Limited {
    fn truncate(&mut self, length: u64) -> IoResult<()> {
        self.file.truncate(length)
    }
}

impl From<ClientDownloadError> for BackendError {
    fn from(error: ClientDownloadError) -> Self {
        match error {
            ClientDownloadError::ResourcePolicy(DownloadPolicyError::LimitExceeded { .. }) => {
                Self::TooLarge
            }
            ClientDownloadError::ReferenceRejected(_)
            | ClientDownloadError::NoHostsAfterRefresh(_) => Self::NotFound,
            ClientDownloadError::Preparation(_) => Self::Invalid,
            _ => Self::Failed,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(lock: bool) -> RemoteFile {
        RemoteFile {
            kind: FileKind::Document,
            path: "/v/synthetic?oh=1&oe=2".into(),
            size: 2048,
            sha256: [1; 32],
            lock: lock.then_some(Lock {
                key: [2; 32],
                sha256: [3; 32],
            }),
        }
    }

    #[test]
    fn a_handle_opens_only_for_its_number_and_shows_nothing() {
        let folder = tempfile::tempdir().unwrap();
        let seal = Arc::new(Seal::create(folder.path()).unwrap());
        let number = |number: &str| References::new(Arc::clone(&seal), number.into());
        for file in [file(true), file(false)] {
            let handle = number("n1").of(&file).unwrap();
            assert!(number("n1").open(&handle).unwrap() == file);
            assert!(number("n2").open(&handle).is_none());
            for secret in ["0202020202", "2f762f73796e", "synthetic"] {
                assert!(!handle.contains(secret));
            }
            for changed in [
                &handle[2..],
                &handle[1..],
                &format!("{handle}00"),
                "",
                "é",
                "+f",
            ] {
                assert!(number("n1").open(changed).is_none(), "{changed}");
            }
        }
    }

    #[test]
    fn a_handle_that_is_too_long_is_left_out() {
        let folder = tempfile::tempdir().unwrap();
        let seal = Arc::new(Seal::create(folder.path()).unwrap());
        let references = References::new(seal, "n1".into());
        let long = |length| RemoteFile {
            path: "a".repeat(length),
            ..file(true)
        };
        let longest = MAX_REFERENCE / 2 - crate::seal::OVERHEAD - 3 - 8 - 3 * 32;
        assert_eq!(references.of(&long(longest)).unwrap().len(), MAX_REFERENCE);
        assert!(references.of(&long(longest + 1)).is_none());
    }

    #[test]
    fn the_limit_counts_the_bytes_of_one_try() {
        let folder = tempfile::tempdir().unwrap();
        let too_large = Arc::new(AtomicBool::new(false));
        let mut output = Limited {
            file: File::create(folder.path().join("file")).unwrap(),
            at: 0,
            limit: 4,
            too_large: Arc::clone(&too_large),
        };
        output.write_all(b"1234").unwrap();
        output.truncate(0).unwrap();
        output.rewind().unwrap();
        output.write_all(b"1234").unwrap();
        assert!(!too_large.load(Ordering::Relaxed));
        assert!(output.write_all(b"5").is_err());
        assert!(too_large.load(Ordering::Relaxed));
    }
}

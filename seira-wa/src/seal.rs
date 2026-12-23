//! Seals the message content that the client keeps for a short time, so that `session.db` has none that can
//! be read without a second file.
//!
//! The client writes a message to its store before the server has it, because WhatsApp cannot give the same
//! message in a readable form twice. The key is not in `session.db`, and a backup must leave out both files.

use std::fs::{self, File, OpenOptions};
use std::io::{Error, ErrorKind, Read as _, Result, Write as _};
use std::path::Path;

use ring::aead::{Aad, CHACHA20_POLY1305, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use ring::hmac;
use ring::rand::{SecureRandom as _, SystemRandom};

const KEY: usize = 32;
const FILE: &str = "content.key";

/// How much longer sealed content is: the nonce and the tag.
pub const OVERHEAD: usize = NONCE_LEN + 16;

/// Where a sealed value belongs. It opens only in the same place.
pub struct Place<'a> {
    pub table: &'a str,
    pub device_id: i32,
    pub row: &'a [&'a str],
}

impl Place<'_> {
    fn bytes(&self) -> Vec<u8> {
        let mut bytes = self.device_id.to_le_bytes().to_vec();
        for part in std::iter::once(&self.table).chain(self.row) {
            bytes.extend((part.len() as u64).to_le_bytes());
            bytes.extend(part.as_bytes());
        }
        bytes
    }
}

pub struct Seal {
    content: LessSafeKey,
    nonces: hmac::Key,
}

impl Seal {
    /// Reads the key in `folder`, which only the owner can open. `None` when there is no whole key.
    pub fn read(folder: &Path) -> Result<Option<Self>> {
        let file = folder.join(FILE);
        match fs::symlink_metadata(&file) {
            Ok(found) if !found.is_file() => {
                return Err(Error::new(ErrorKind::InvalidInput, "the key is a link"));
            }
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        }
        #[cfg(unix)]
        crate::session::owner_only(&file, 0o600)?;
        let mut key = Vec::new();
        File::open(file)?
            .take(KEY as u64 + 1)
            .read_to_end(&mut key)?;
        Ok(<[u8; KEY]>::try_from(key).ok().map(|key| Self::new(&key)))
    }

    /// Writes a new key to `folder`. Nothing that was sealed before can be opened after this.
    pub fn create(folder: &Path) -> Result<Self> {
        let mut key = [0; KEY];
        SystemRandom::new()
            .fill(&mut key)
            .map_err(|_| Error::other("no random numbers"))?;
        let new = folder.join("content.key.new");
        match fs::remove_file(&new) {
            Err(error) if error.kind() != ErrorKind::NotFound => return Err(error),
            _ => {}
        }
        let mut options = OpenOptions::new();
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.write(true).create_new(true).open(&new)?;
        file.write_all(&key)?;
        file.sync_all()?;
        drop(file);
        fs::rename(new, folder.join(FILE))?;
        // A lost name after a power cut would make the sealed messages unreadable.
        #[cfg(unix)]
        File::open(folder)?.sync_all()?;
        Ok(Self::new(&key))
    }

    fn new(key: &[u8; KEY]) -> Self {
        let key = hmac::Key::new(hmac::HMAC_SHA256, key);
        let part = |name: &str| hmac::sign(&key, name.as_bytes());
        let content = UnboundKey::new(&CHACHA20_POLY1305, part("content").as_ref());
        Self {
            content: LessSafeKey::new(content.expect("the key has 32 bytes")),
            nonces: hmac::Key::new(hmac::HMAC_SHA256, part("nonce").as_ref()),
        }
    }

    /// The same content in the same place gives the same bytes, and any other content gets another nonce.
    /// So the store can still compare what it has with what it gets.
    pub fn seal(&self, place: &Place<'_>, content: &[u8]) -> Vec<u8> {
        let place = place.bytes();
        let mut nonce = hmac::Context::with_key(&self.nonces);
        nonce.update(&(place.len() as u64).to_le_bytes());
        nonce.update(&place);
        nonce.update(content);
        let nonce: [u8; NONCE_LEN] = std::array::from_fn({
            let tag = nonce.sign();
            move |at| tag.as_ref()[at]
        });
        let mut sealed = Vec::with_capacity(content.len() + OVERHEAD);
        sealed.extend(nonce);
        sealed.extend(content);
        let tag = self
            .content
            .seal_in_place_separate_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(place),
                &mut sealed[NONCE_LEN..],
            )
            .expect("a message is far below the limit of the cipher");
        sealed.extend(tag.as_ref());
        sealed
    }

    /// `None` when the bytes were not sealed with this key for this place.
    pub fn open(&self, place: &Place<'_>, sealed: &[u8]) -> Option<Vec<u8>> {
        let (nonce, content) = sealed.split_first_chunk::<NONCE_LEN>()?;
        let mut content = content.to_vec();
        let nonce = Nonce::assume_unique_for_key(*nonce);
        let length = self
            .content
            .open_in_place(nonce, Aad::from(place.bytes()), &mut content)
            .ok()?
            .len();
        content.truncate(length);
        Some(content)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLACE: Place<'_> = Place {
        table: "t",
        device_id: 1,
        row: &["ab", "c"],
    };

    #[test]
    fn content_opens_only_in_its_place_and_with_its_key() {
        let folder = tempfile::tempdir().unwrap();
        assert!(Seal::read(folder.path()).unwrap().is_none());
        let seal = Seal::create(folder.path()).unwrap();
        let sealed = seal.seal(&PLACE, b"synthetic");
        assert_eq!(sealed.len(), b"synthetic".len() + OVERHEAD);
        assert!(
            !sealed
                .windows(4)
                .any(|part| b"synthetic".windows(4).any(|own| own == part))
        );
        assert_eq!(seal.open(&PLACE, &sealed).unwrap(), b"synthetic");

        for other in [
            Place {
                table: "u",
                ..PLACE
            },
            Place {
                device_id: 2,
                ..PLACE
            },
            Place {
                row: &["a", "bc"],
                ..PLACE
            },
        ] {
            assert!(seal.open(&other, &sealed).is_none());
        }
        for at in 0..sealed.len() {
            let mut changed = sealed.clone();
            changed[at] ^= 1;
            assert!(seal.open(&PLACE, &changed).is_none(), "{at}");
        }
        assert!(seal.open(&PLACE, b"short").is_none());

        let again = Seal::read(folder.path()).unwrap().unwrap();
        assert_eq!(again.open(&PLACE, &sealed).unwrap(), b"synthetic");
        let other = Seal::create(folder.path()).unwrap();
        assert!(other.open(&PLACE, &sealed).is_none());
    }

    #[test]
    fn only_the_same_content_in_the_same_place_gives_the_same_bytes() {
        let folder = tempfile::tempdir().unwrap();
        let seal = Seal::create(folder.path()).unwrap();
        let first = seal.seal(&PLACE, b"one");
        assert_eq!(seal.seal(&PLACE, b"one"), first);
        assert_ne!(seal.seal(&PLACE, b"two")[..NONCE_LEN], first[..NONCE_LEN]);
        let other = Place {
            device_id: 2,
            ..PLACE
        };
        assert_ne!(seal.seal(&other, b"one")[..NONCE_LEN], first[..NONCE_LEN]);
    }

    #[test]
    fn a_part_of_a_key_is_not_a_key() {
        let folder = tempfile::tempdir().unwrap();
        for length in [0, 31, 33] {
            fs::write(folder.path().join(FILE), vec![7; length]).unwrap();
            assert!(Seal::read(folder.path()).unwrap().is_none(), "{length}");
        }
    }
}

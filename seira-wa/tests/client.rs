#![allow(clippy::field_reassign_with_default)]

mod whatsapp;

use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use seira_wa::backend::{Backend, BackendError, Code};
use seira_wa::client::{ClientBackend, Network};
use tempfile::TempDir;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use whatsapp::{Dial, NoHttp, SignOut, WhatsApp};
use whatsapp_rust::handshake::NoiseCertPolicy;
use whatsapp_rust::wacore_binary::Node;
use whatsapp_rust::{ClientOptions, NodeBuilder};

const NUMBER: &str = "n1";
const PHONE: &str = "10000000000";

struct Rig {
    server: Arc<WhatsApp>,
    folder: TempDir,
    backend: ClientBackend,
}

impl Rig {
    async fn start(refs: &[&str]) -> Self {
        let server = WhatsApp::start(refs);
        let folder = TempDir::new().unwrap();
        let backend = open(folder.path(), &server).await.unwrap();
        Self {
            server,
            folder,
            backend,
        }
    }

    /// Links the number like a person who scans the first code.
    async fn link(&self) -> Result<(), BackendError> {
        let scan = |code: Code| self.server.scan(code.value());
        self.backend.link_qr(never(), NUMBER, scan).await
    }

    async fn logout(&self) -> Result<(), BackendError> {
        self.backend.logout(never(), NUMBER).await
    }

    /// The process ends and starts again.
    async fn restart(self) -> Self {
        let Self {
            server,
            folder,
            backend,
        } = self;
        drop(backend);
        let backend = open(folder.path(), &server).await.unwrap();
        Self {
            server,
            folder,
            backend,
        }
    }

    /// If the session store holds `bytes` anywhere, also in deleted rows.
    fn stores(&self, bytes: &[u8]) -> bool {
        fs::read_dir(self.folder.path()).unwrap().any(|file| {
            let content = fs::read(file.unwrap().path()).unwrap();
            content.windows(bytes.len()).any(|window| window == bytes)
        })
    }
}

async fn open(folder: &Path, server: &Arc<WhatsApp>) -> Result<ClientBackend, BackendError> {
    let mut options = ClientOptions::default();
    options.override_version = Some((2, 3000, 1));
    options.noise_cert_policy = NoiseCertPolicy::DangerSkipCertChainVerify;
    let network = Network {
        transport: Arc::new(Dial(Arc::clone(server))),
        http: Arc::new(NoHttp),
        options,
    };
    ClientBackend::open(folder, network).await
}

fn never() -> CancellationToken {
    CancellationToken::new()
}

/// The keys in a QR code, as the store holds them.
fn keys(qr: &str) -> Vec<Vec<u8>> {
    use base64::Engine as _;
    qr.split(',')
        .skip(1)
        .take(3)
        .map(|key| base64::prelude::BASE64_STANDARD.decode(key).unwrap())
        .collect()
}

#[tokio::test(start_paused = true)]
async fn each_qr_code_reaches_the_caller_when_it_is_issued() {
    let rig = Rig::start(&["ref-a", "ref-b", "ref-c"]).await;
    let start = Instant::now();
    let mut codes = Vec::new();
    let result = rig
        .backend
        .link_qr(never(), NUMBER, |code| {
            let part = code.value().split(',').next().unwrap().to_owned();
            codes.push((start.elapsed().as_secs(), part));
        })
        .await;
    assert_eq!(result, Err(BackendError::CodeExpired));
    // WhatsApp shows the first code for a minute and each later one for 20 seconds.
    let want = [(0, "ref-a"), (60, "ref-b"), (80, "ref-c")];
    assert_eq!(codes, want.map(|(at, part)| (at, part.to_owned())));
}

#[tokio::test(start_paused = true)]
async fn a_phone_gets_a_pairing_code_and_no_qr_code() {
    let rig = Rig::start(&["ref-a"]).await;
    let cancel = CancellationToken::new();
    let codes = Mutex::new(Vec::new());
    let result = rig
        .backend
        .link_code(cancel.clone(), NUMBER, PHONE, |code| {
            codes.lock().unwrap().push(code.value().to_owned());
            cancel.cancel();
        })
        .await;
    assert_eq!(result, Err(BackendError::Cancelled));
    let codes = codes.into_inner().unwrap();
    assert_eq!(codes.len(), 1);
    let symbols = codes[0].bytes().filter(u8::is_ascii_alphanumeric).count();
    assert_eq!(symbols, 8, "{}", codes[0]);
}

#[tokio::test(start_paused = true)]
async fn a_link_survives_a_restart() {
    let rig = Rig::start(&["ref-a"]).await;
    assert_eq!(rig.link().await, Ok(()));

    let rig = rig.restart().await;
    // Still linked: a second link is refused before the client connects.
    let connections = rig.server.connections();
    assert_eq!(rig.link().await, Err(BackendError::Rejected));
    assert_eq!(rig.server.connections(), connections);
    assert_eq!(rig.logout().await, Ok(()));
    assert_eq!(rig.logout().await, Err(BackendError::NotLinked));
}

#[tokio::test(start_paused = true)]
async fn logout_deletes_the_keys() {
    let rig = Rig::start(&["ref-a"]).await;
    let mut held = Vec::new();
    let result = rig
        .backend
        .link_qr(never(), NUMBER, |code| {
            held = keys(code.value());
            rig.server.scan(code.value());
        })
        .await;
    assert_eq!(result, Ok(()));
    assert_eq!(held.len(), 3);
    for key in &held {
        assert!(rig.stores(key));
    }
    assert_eq!(rig.logout().await, Ok(()));
    for key in &held {
        assert!(!rig.stores(key));
    }
}

#[tokio::test(start_paused = true)]
async fn a_logout_that_whatsapp_does_not_confirm_keeps_the_keys() {
    let rig = Rig::start(&["ref-a"]).await;
    assert_eq!(rig.link().await, Ok(()));

    rig.server.on_sign_out(SignOut::Refuse);
    assert_eq!(rig.logout().await, Err(BackendError::Failed));
    rig.server.on_sign_out(SignOut::Accept);
    rig.server.set_unreachable(true);
    assert_eq!(rig.logout().await, Err(BackendError::Failed));
    rig.server.set_unreachable(false);
    let rig = rig.restart().await;
    assert_eq!(rig.logout().await, Ok(()));
}

#[tokio::test(start_paused = true)]
async fn logout_works_after_the_person_removed_the_device_on_the_phone() {
    let rig = Rig::start(&["ref-a"]).await;
    assert_eq!(rig.link().await, Ok(()));
    rig.server.remove_device();
    assert_eq!(rig.logout().await, Ok(()));
    assert_eq!(rig.logout().await, Err(BackendError::NotLinked));
}

#[tokio::test(start_paused = true)]
async fn a_cancelled_link_keeps_nothing() {
    let rig = Rig::start(&["ref-a"]).await;
    let cancel = CancellationToken::new();
    let mut held = Vec::new();
    let result = rig
        .backend
        .link_qr(cancel.clone(), NUMBER, |code| {
            held = keys(code.value());
            cancel.cancel();
        })
        .await;
    assert_eq!(result, Err(BackendError::Cancelled));
    for key in &held {
        assert!(!rig.stores(key));
    }
    assert_eq!(rig.logout().await, Err(BackendError::NotLinked));
    assert_eq!(rig.link().await, Ok(()));
}

#[tokio::test(start_paused = true)]
async fn a_refused_pairing_keeps_nothing() {
    let rig = Rig::start(&["ref-a"]).await;
    let mut held = Vec::new();
    let result = rig
        .backend
        .link_qr(never(), NUMBER, |code| {
            held = keys(code.value());
            rig.server.scan_with_wrong_secret(code.value());
        })
        .await;
    assert_eq!(result, Err(BackendError::Rejected));
    for key in &held {
        assert!(!rig.stores(key));
    }
    assert_eq!(rig.logout().await, Err(BackendError::NotLinked));
}

#[tokio::test(start_paused = true)]
async fn a_link_without_a_connection_fails() {
    let rig = Rig::start(&["ref-a"]).await;
    rig.server.set_unreachable(true);
    assert_eq!(rig.link().await, Err(BackendError::Failed));
    assert_eq!(rig.logout().await, Err(BackendError::NotLinked));
}

#[tokio::test(start_paused = true)]
async fn a_message_is_left_with_whatsapp() {
    const TEXT: &[u8] = b"synthetic private text";
    let rig = Rig::start(&["ref-a"]).await;
    rig.server.leave_waiting(message("MESSAGE-1", TEXT));
    assert_eq!(rig.link().await, Ok(()));
    assert_eq!(rig.logout().await, Ok(()));

    assert!(!rig.stores(TEXT));
    let received = rig.server.received();
    assert!(!received.is_empty());
    for node in received {
        assert_ne!(
            node.attrs().optional_string("id").as_deref(),
            Some("MESSAGE-1")
        );
        assert_ne!(node.tag, "receipt");
        assert_ne!(node.tag, "presence");
    }
}

fn message(id: &str, text: &[u8]) -> Node {
    let content = NodeBuilder::new("enc")
        .attr("v", "2")
        .attr("type", "msg")
        .bytes(text.to_vec())
        .build();
    NodeBuilder::new("message")
        .attr("id", id)
        .attr("from", "10000000001@s.whatsapp.net")
        .attr("type", "text")
        .attr("t", "1700000000")
        .attr("offline", "0")
        .children([content])
        .build()
}

#[tokio::test(start_paused = true)]
async fn keys_of_a_link_that_never_completed_are_deleted_at_the_start() {
    let rig = Rig::start(&["ref-a"]).await;
    let held = Mutex::new(Vec::new());
    {
        let link = rig.backend.link_qr(never(), NUMBER, |code| {
            *held.lock().unwrap() = keys(code.value());
        });
        // The process ends while the code is on the screen.
        let until_code = async {
            while held.lock().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::select! {
            _ = link => panic!("the link ended"),
            () = until_code => {}
        }
    }
    let held = held.into_inner().unwrap();
    assert!(rig.stores(&held[0]));
    let rig = rig.restart().await;
    for key in &held {
        assert!(!rig.stores(key));
    }
}

#[cfg(unix)]
#[tokio::test(start_paused = true)]
async fn only_the_owner_can_read_the_store() {
    use std::os::unix::fs::{PermissionsExt, symlink};

    let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
    let server = WhatsApp::start(&[]);
    let parent = TempDir::new().unwrap();
    let folder = parent.path().join("wa");
    let backend = open(&folder, &server).await.unwrap();
    assert_eq!(mode(&folder), 0o700);
    let files: Vec<_> = fs::read_dir(&folder)
        .unwrap()
        .map(|file| file.unwrap().path())
        .collect();
    assert!(!files.is_empty());
    for file in &files {
        assert_eq!(mode(file), 0o600, "{}", file.display());
    }
    drop(backend);

    // A store that others could read becomes private again.
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o755)).unwrap();
    fs::set_permissions(folder.join("session.db"), fs::Permissions::from_mode(0o644)).unwrap();
    drop(open(&folder, &server).await.unwrap());
    assert_eq!(mode(&folder), 0o700);
    assert_eq!(mode(&folder.join("session.db")), 0o600);

    // A link could send the keys to another folder.
    let linked = parent.path().join("linked");
    symlink(&folder, &linked).unwrap();
    assert!(open(&linked, &server).await.is_err());
    let other = parent.path().join("other");
    fs::create_dir(&other).unwrap();
    symlink(folder.join("session.db"), other.join("session.db")).unwrap();
    assert!(open(&other, &server).await.is_err());
}

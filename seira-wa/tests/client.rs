#![allow(clippy::field_reassign_with_default)]

#[cfg(target_os = "linux")]
mod sockets;
#[expect(dead_code, reason = "tests/live.rs uses the rest")]
mod whatsapp;

use std::fs;
use std::path::Path;
use std::pin::pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use diesel::connection::SimpleConnection;
use diesel::{Connection, RunQueryDsl, SqliteConnection};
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

    fn store(&self) -> SqliteConnection {
        let file = self.folder.path().join("session.db");
        SqliteConnection::establish(file.to_str().unwrap()).unwrap()
    }

    fn change_store(&self, sql: &str) {
        self.store().batch_execute(sql).unwrap();
    }

    /// The keys of the only device, in the form of a QR code. A phone gets them in another way.
    fn stored_qr(&self) -> String {
        use base64::Engine as _;

        #[derive(diesel::QueryableByName)]
        struct Keys {
            #[diesel(sql_type = diesel::sql_types::Binary)]
            identity_key: Vec<u8>,
            #[diesel(sql_type = diesel::sql_types::Binary)]
            adv_secret_key: Vec<u8>,
        }
        let keys: Keys = diesel::sql_query("SELECT identity_key, adv_secret_key FROM device")
            .get_result(&mut self.store())
            .unwrap();
        let text = |key: &[u8]| base64::prelude::BASE64_STANDARD.encode(key);
        // The public half is the last part.
        let identity = text(&keys.identity_key[32..]);
        format!("ref,noise,{identity},{}", text(&keys.adv_secret_key))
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

#[cfg(target_os = "linux")]
#[tokio::test]
async fn the_client_opens_no_listening_socket() {
    let rig = Rig::start(&["2@first"]).await;
    let check = || assert_eq!(sockets::listening(std::process::id()), Vec::<String>::new());
    let mut checked = false;
    let scan = |code: Code| {
        check();
        checked = true;
        rig.server.scan(code.value());
    };
    rig.backend.link_qr(never(), NUMBER, scan).await.unwrap();
    assert!(checked);
    check();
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
async fn new_codes_cannot_extend_a_link_beyond_the_limit_of_the_server() {
    let refs: Vec<String> = (0..30).map(|part| format!("ref-{part}")).collect();
    let rig = Rig::start(&refs.iter().map(String::as_str).collect::<Vec<_>>()).await;
    let start = Instant::now();
    let result = rig.backend.link_qr(never(), NUMBER, |_| {}).await;
    assert_eq!(result, Err(BackendError::Failed));
    let seconds = start.elapsed().as_secs();
    assert!((370..420).contains(&seconds), "{seconds}");
}

#[tokio::test(start_paused = true)]
async fn a_phone_gets_a_pairing_code_and_no_qr_code() {
    let rig = Rig::start(&["ref-a"]).await;
    let mut codes = Vec::new();
    let mut end = Instant::now();
    let result = rig
        .backend
        .link_code(never(), NUMBER, PHONE, |code| {
            codes.push(code.value().to_owned());
            end = Instant::now() + Duration::from_secs(code.expires_in_secs().into());
        })
        .await;
    assert_eq!(result, Err(BackendError::CodeExpired));
    // The person has a few seconds more than the code shows.
    let late = end.elapsed().as_secs();
    assert!((4..8).contains(&late), "{late}");
    assert_eq!(codes.len(), 1);
    let symbols = codes[0].bytes().filter(u8::is_ascii_alphanumeric).count();
    assert_eq!(symbols, 8, "{}", codes[0]);
}

#[tokio::test(start_paused = true)]
async fn a_phone_that_confirms_at_the_last_moment_is_linked() {
    let rig = Rig::start(&["ref-a"]).await;
    let (sender, mut code) = tokio::sync::mpsc::unbounded_channel();
    let link = rig.backend.link_code(never(), NUMBER, PHONE, |code| {
        sender.send(code.expires_in_secs()).unwrap();
    });
    let confirm = async {
        let lifetime = code.recv().await.unwrap();
        tokio::time::sleep(Duration::from_secs(u64::from(lifetime) + 2)).await;
        rig.server.scan(&rig.stored_qr());
    };
    let (linked, ()) = tokio::join!(link, confirm);
    assert_eq!(linked, Ok(()));
    assert_eq!(rig.logout().await, Ok(()));
}

#[tokio::test(start_paused = true)]
async fn a_link_whose_keys_cannot_be_stored_is_undone() {
    let rig = Rig::start(&["ref-a"]).await;
    let result = rig
        .backend
        .link_qr(never(), NUMBER, |code| {
            // From here on, no key of the device reaches the file.
            rig.change_store(
                "CREATE TRIGGER full BEFORE UPDATE ON device
                 BEGIN SELECT RAISE(ABORT, 'synthetic'); END",
            );
            rig.server.scan(code.value());
        })
        .await;
    assert_eq!(result, Err(BackendError::Failed));
    assert_eq!(rig.server.sign_outs(), 1);
    rig.change_store("DROP TRIGGER full");
    assert_eq!(rig.logout().await, Err(BackendError::NotLinked));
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
    // The server gives up after 30 seconds.
    let limit = Duration::from_secs(30);

    for sign_out in [SignOut::Refuse, SignOut::Ignore] {
        rig.server.on_sign_out(sign_out);
        let start = Instant::now();
        assert_eq!(rig.logout().await, Err(BackendError::Failed));
        assert!(start.elapsed() < limit, "{:?}", start.elapsed());
    }
    rig.server.on_sign_out(SignOut::Accept);
    rig.server.set_unreachable(true);
    let start = Instant::now();
    assert_eq!(rig.logout().await, Err(BackendError::Failed));
    assert!(start.elapsed() < limit, "{:?}", start.elapsed());
    rig.server.set_unreachable(false);
    let rig = rig.restart().await;
    assert_eq!(rig.logout().await, Ok(()));
}

fn failure(reason: &str) -> Node {
    NodeBuilder::new("failure").attr("reason", reason).build()
}

fn conflict(kind: &str) -> Node {
    let conflict = NodeBuilder::new("conflict").attr("type", kind).build();
    NodeBuilder::new("stream:error")
        .children([conflict])
        .build()
}

fn stream_error(code: &str) -> Node {
    NodeBuilder::new("stream:error").attr("code", code).build()
}

#[tokio::test(start_paused = true)]
async fn logout_works_after_the_person_removed_the_device_on_the_phone() {
    for answer in [
        failure("401"),
        conflict("device_removed"),
        stream_error("401"),
        stream_error("516"),
    ] {
        let rig = Rig::start(&["ref-a"]).await;
        assert_eq!(rig.link().await, Ok(()));
        rig.server.refuse_sign_in(Some(answer));
        assert_eq!(rig.logout().await, Ok(()));
        assert_eq!(rig.logout().await, Err(BackendError::NotLinked));
    }
}

#[tokio::test(start_paused = true)]
async fn a_refused_sign_in_does_not_prove_that_the_device_is_gone() {
    // A locked account, an unknown refusal and an unknown conflict.
    for answer in [failure("403"), failure("406"), conflict("other")] {
        let rig = Rig::start(&["ref-a"]).await;
        assert_eq!(rig.link().await, Ok(()));
        rig.server.refuse_sign_in(Some(answer));
        assert_eq!(rig.logout().await, Err(BackendError::Rejected));
        rig.server.refuse_sign_in(None);
        assert_eq!(rig.logout().await, Ok(()));
        assert_eq!(rig.server.sign_outs(), 1);
    }
}

#[tokio::test(start_paused = true)]
async fn a_link_that_stops_after_the_scan_signs_the_device_out() {
    let rig = Rig::start(&["ref-a"]).await;
    rig.server.stall_sign_in();
    let cancel = CancellationToken::new();
    let scan = |code: Code| rig.server.scan(code.value());
    let link = rig.backend.link_qr(cancel.clone(), NUMBER, scan);
    let stop = async {
        while rig.server.connections() < 2 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
        cancel.cancel();
    };
    let (linked, ()) = tokio::join!(link, stop);
    assert_eq!(linked, Err(BackendError::Cancelled));
    assert_eq!(rig.server.sign_outs(), 1);
    assert_eq!(rig.logout().await, Err(BackendError::NotLinked));
}

#[tokio::test(start_paused = true)]
async fn a_link_is_kept_when_the_process_ends_soon_after_it() {
    let rig = Rig::start(&["ref-a"]).await;
    // The client still holds its store.
    let ended = tokio::time::timeout(Duration::from_secs(5), rig.link()).await;
    assert!(ended.is_err());
    let rig = rig.restart().await;
    assert_eq!(rig.logout().await, Ok(()));
    assert_eq!(rig.server.sign_outs(), 1);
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

#[tokio::test]
async fn a_second_link_waits_until_the_first_one_has_ended() {
    let rig = Rig::start(&["ref-a"]).await;
    let cancel = CancellationToken::new();
    let (shown, mut codes) = tokio::sync::mpsc::unbounded_channel();
    let first = rig.backend.link_qr(cancel.clone(), NUMBER, move |_| {
        let _ = shown.send(());
    });
    let second = async {
        codes.recv().await.unwrap();
        let before = rig.server.connections();
        let mut link = pin!(rig.link());
        let early = tokio::time::timeout(Duration::from_millis(500), &mut link).await;
        assert!(early.is_err());
        assert_eq!(rig.server.connections(), before);
        cancel.cancel();
        link.await
    };
    let (first, second) = tokio::join!(first, second);
    assert_eq!(first, Err(BackendError::Cancelled));
    assert_eq!(second, Ok(()));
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
async fn a_message_is_not_read_or_kept() {
    const TEXT: &[u8] = b"synthetic private text";
    let rig = Rig::start(&["ref-a"]).await;
    for (tag, id, from) in [
        ("message", "CHAT", "10000000001@s.whatsapp.net"),
        ("message", "GROUP", "120363000000000002@g.us"),
        ("message", "NEWS", "120363000000000001@newsletter"),
        ("message", "STATUS-1", "status@broadcast"),
        ("status", "STATUS-2", "status@broadcast"),
    ] {
        rig.server.leave_waiting(message(tag, id, from, TEXT));
    }
    assert_eq!(rig.link().await, Ok(()));
    assert!(!rig.stores(TEXT));

    let received = rig.server.received();
    assert!(!received.is_empty());
    for node in received {
        // A receipt would say that the message arrived or ask for it again.
        assert_ne!(node.tag, "receipt");
        assert_ne!(node.tag, "presence");
        let id = node.attrs().optional_string("id").map(|id| id.into_owned());
        assert!(!matches!(id.as_deref(), Some("CHAT" | "GROUP")), "{id:?}");
    }
}

fn message(tag: &'static str, id: &str, from: &str, text: &[u8]) -> Node {
    let content = NodeBuilder::new("enc")
        .attr("v", "2")
        .attr("type", "msg")
        .bytes(text.to_vec())
        .build();
    NodeBuilder::new(tag)
        .attr("id", id)
        .attr("from", from)
        .attr("participant", "10000000001@s.whatsapp.net")
        .attr("type", "text")
        .attr("t", "1700000000")
        .attr("offline", "0")
        .children([content])
        .build()
}

#[tokio::test]
async fn the_start_empties_the_log_of_a_process_that_ended_early() {
    let old = Rig::start(&[]).await;
    let mut connection = old.store();
    connection
        .batch_execute(
            "PRAGMA secure_delete = ON;
             CREATE TABLE deleted (key TEXT);
             INSERT INTO deleted VALUES ('synthetic deleted key');
             DELETE FROM deleted;",
        )
        .unwrap();
    // The connection is open, so its log still has the row. A copy looks like the end of a process.
    let key = b"synthetic deleted key";
    assert!(old.stores(key));
    let folder = TempDir::new().unwrap();
    for file in ["session.db", "session.db-wal"] {
        fs::copy(old.folder.path().join(file), folder.path().join(file)).unwrap();
    }
    let backend = open(folder.path(), &old.server).await.unwrap();
    let rig = Rig {
        server: Arc::clone(&old.server),
        folder,
        backend,
    };
    assert!(!rig.stores(key));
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
    let target = parent.path().join("target");
    fs::create_dir(&target).unwrap();
    symlink(&target, &linked).unwrap();
    assert!(open(&linked, &server).await.is_err());
    assert_eq!(fs::read_dir(&target).unwrap().count(), 0);
    let other = parent.path().join("other");
    fs::create_dir(&other).unwrap();
    symlink(folder.join("session.db"), other.join("session.db")).unwrap();
    assert!(open(&other, &server).await.is_err());
}

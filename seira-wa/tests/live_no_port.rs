//! A connected number, and the client binary with a data folder, open no listening socket.
#![cfg(all(target_os = "linux", feature = "client"))]
#![allow(clippy::field_reassign_with_default)]

mod sockets;
#[expect(dead_code, reason = "tests/live.rs uses the rest")]
mod whatsapp;

use std::io::{self, BufRead, BufReader, Write};
use std::path::Path;
use std::process::{self, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use seira_wa::backend::{Backend, Code};
use seira_wa::client::{ClientBackend, Network};
use seira_wa::engine::Engine;
use serde_json::{Value, json};
use sockets::listening;
use tempfile::TempDir;
use tokio::sync::mpsc;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;
use whatsapp::{Dial, NoHttp, WhatsApp};
use whatsapp_rust::ClientOptions;
use whatsapp_rust::handshake::NoiseCertPolicy;

const PATIENCE: Duration = Duration::from_secs(20);

/// Gives each whole frame to the test.
struct Output(mpsc::UnboundedSender<Value>);

impl Write for Output {
    fn write(&mut self, line: &[u8]) -> io::Result<usize> {
        let frame = serde_json::from_slice(line)?;
        self.0.send(frame).map_err(|_| io::ErrorKind::BrokenPipe)?;
        Ok(line.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

async fn open(folder: &Path, server: &Arc<WhatsApp>) -> ClientBackend {
    let mut options = ClientOptions::default();
    options.override_version = Some((2, 3000, 1));
    options.noise_cert_policy = NoiseCertPolicy::DangerSkipCertChainVerify;
    let network = Network {
        transport: Arc::new(Dial(Arc::clone(server))),
        http: Arc::new(NoHttp),
        options,
    };
    ClientBackend::open(folder, network).await.unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_connected_number_opens_no_listening_socket() {
    let server = WhatsApp::start(&["ref"]);
    let folder = TempDir::new().unwrap();
    let backend = open(folder.path(), &server).await;
    let scan = |code: Code| server.scan(code.value());
    let linked = backend.link_qr(CancellationToken::new(), "n1", scan).await;
    assert_eq!(linked, Ok(()));
    drop(backend);

    let (reader, mut input) = io::pipe().unwrap();
    let (sender, mut events) = mpsc::unbounded_channel();
    let backend = Arc::new(open(folder.path(), &server).await);
    let engine = Engine::start(backend, Output(sender)).unwrap();
    let served = tokio::spawn(async move { engine.serve(BufReader::new(reader)).await });
    writeln!(input, "{}", json!({ "type": "numbers", "numbers": ["n1"] })).unwrap();
    let connected = async {
        loop {
            let event: Value = events.recv().await.expect("the helper ended");
            if event["type"] == "status" && event["state"] == "connected" {
                break;
            }
        }
    };
    timeout(PATIENCE, connected).await.expect("not connected");
    assert_eq!(listening(process::id()), Vec::<String>::new());

    writeln!(input, "{}", json!({ "type": "shutdown" })).unwrap();
    assert_eq!(served.await.unwrap(), Ok(()));
}

#[test]
fn the_client_binary_with_a_data_folder_opens_no_listening_socket() {
    let folder = TempDir::new().unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_seira-wa"))
        .env("SEIRA_WA_DATA_DIR", folder.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut events = BufReader::new(child.stdout.take().unwrap()).lines();
    let hello: Value = serde_json::from_str(&events.next().unwrap().unwrap()).unwrap();

    assert_eq!(hello["type"], "hello");
    // Without this, a binary that ignores the folder would pass too.
    assert!(folder.path().join("session.db").exists());
    assert_eq!(listening(child.id()), Vec::<String>::new());

    writeln!(input, "{}", json!({ "type": "shutdown" })).unwrap();
    assert!(child.wait().unwrap().success());
}

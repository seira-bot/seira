//! `seira-wa` talks to the server only over stdin and stdout.
#![cfg(target_os = "linux")]

mod sockets;

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::os::unix::net::UnixListener;
use std::process::{self, Command, Stdio};

use serde_json::{Value, json};
use sockets::listening;

#[test]
fn the_process_opens_no_listening_socket() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_seira-wa"))
        .env_remove("SEIRA_WA_DATA_DIR")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut events = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut next = || -> Value { serde_json::from_str(&events.next().unwrap().unwrap()).unwrap() };

    assert_eq!(next()["type"], "hello");
    assert_eq!(listening(child.id()), Vec::<String>::new());
    let link = json!({ "type": "link_qr", "id": "r1", "number": "n1" });
    writeln!(input, "{link}").unwrap();
    while next()["type"] != "result" {}
    assert_eq!(listening(child.id()), Vec::<String>::new());

    writeln!(input, "{}", json!({ "type": "shutdown" })).unwrap();
    assert!(child.wait().unwrap().success());
}

/// Without this, a mistake in the helper would make the test above pass for every process.
#[test]
fn the_check_finds_a_listening_socket() {
    let folder = tempfile::tempdir().unwrap();
    let _tcp = TcpListener::bind("127.0.0.1:0").unwrap();
    let _unix = UnixListener::bind(folder.path().join("s")).unwrap();
    let found = listening(process::id());
    let tables: Vec<&str> = found
        .iter()
        .filter_map(|line| line.split(':').next())
        .collect();
    assert_eq!(tables, ["tcp", "unix"]);
}

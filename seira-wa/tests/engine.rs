mod fake;

use std::io::{self, BufRead, BufReader, PipeWriter, Read, Write};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use fake::{Call, FakeBackend, Then};
use seira_wa::ack::Unconfirmed;
use seira_wa::backend::BackendError;
use seira_wa::engine::{Engine, MAX_IN_FLIGHT};
use seira_wa::event::Event;
use seira_wa::stdio::{FrameError, MAX_FRAME_BYTES};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::Instant;

const QR_TTL: Duration = Duration::from_secs(20);
const AT_ONCE: Then = Then::LinkedAfter(Duration::ZERO);
/// A call that ends only because the engine cancels it.
const HANGS: Duration = Duration::from_secs(3600);

/// Gives each whole frame to the test, with the moment of its write.
struct Output(mpsc::UnboundedSender<(Instant, Value)>);

impl Write for Output {
    fn write(&mut self, line: &[u8]) -> io::Result<usize> {
        let frame = serde_json::from_slice(line)?;
        self.0
            .send((Instant::now(), frame))
            .map_err(|_| io::ErrorKind::BrokenPipe)?;
        Ok(line.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// An engine that serves on a task. The test holds the server's ends of both pipes.
struct Rig {
    engine: Arc<Engine<FakeBackend, Output>>,
    backend: Arc<FakeBackend>,
    input: PipeWriter,
    events: mpsc::UnboundedReceiver<(Instant, Value)>,
    served: JoinHandle<Result<(), FrameError>>,
}

impl Rig {
    async fn start(backend: FakeBackend) -> Self {
        let backend = Arc::new(backend);
        let (reader, input) = io::pipe().unwrap();
        let (sender, events) = mpsc::unbounded_channel();
        let engine = Engine::start(Arc::clone(&backend), Output(sender)).unwrap();
        let served = tokio::spawn({
            let engine = Arc::clone(&engine);
            async move { engine.serve(BufReader::new(reader)).await }
        });
        let mut rig = Self {
            engine,
            backend,
            input,
            events,
            served,
        };
        assert_eq!(rig.next().await, json!({ "type": "hello", "version": 1 }));
        rig
    }

    fn send(&mut self, frame: Value) {
        writeln!(self.input, "{frame}").unwrap();
    }

    async fn next(&mut self) -> Value {
        self.events.recv().await.unwrap().1
    }

    /// Sends `shutdown` and checks that the engine writes nothing more.
    async fn shutdown(mut self) {
        self.send(json!({ "type": "shutdown" }));
        assert_eq!(self.served.await.unwrap(), Ok(()));
        assert!(self.events.try_recv().is_err());
    }
}

#[tokio::test(start_paused = true)]
async fn the_backend_gets_each_list_of_numbers_in_its_order() {
    let mut rig = Rig::start(idle()).await;
    assert_eq!(rig.backend.calls(), []);
    let lists: [&[&str]; 3] = [&["n1", "n2"], &["n2"], &[]];
    for numbers in lists {
        rig.send(json!({ "type": "numbers", "numbers": numbers }));
    }
    let backend = Arc::clone(&rig.backend);
    rig.shutdown().await;
    let wanted = lists.map(|numbers| Call::ServeOnly {
        numbers: numbers.iter().map(|&number| number.into()).collect(),
    });
    assert_eq!(backend.calls(), wanted);
}

fn idle() -> FakeBackend {
    FakeBackend::linking(&[])
}

fn link_qr(id: &str, number: &str) -> Value {
    json!({ "type": "link_qr", "id": id, "number": number })
}

fn logout(id: &str) -> Value {
    logout_of(id, "n1")
}

fn logout_of(id: &str, number: &str) -> Value {
    json!({ "type": "logout", "id": id, "number": number })
}

fn status(state: &str) -> Value {
    json!({ "type": "status", "number": "n1", "state": state })
}

fn done(id: &str) -> Value {
    json!({ "type": "result", "id": id, "number": "n1", "ok": true })
}

fn failed(id: &str, number: &str, error: &str) -> Value {
    json!({ "type": "result", "id": id, "number": number, "ok": false, "error": error })
}

#[tokio::test(start_paused = true)]
async fn link_qr_sends_each_code_when_it_is_issued() {
    let mut rig = Rig::start(FakeBackend::linking(&[
        ("2@first", QR_TTL, Then::Expires),
        ("2@second", QR_TTL, Then::Expires),
        ("2@third", QR_TTL, AT_ONCE),
    ]))
    .await;
    rig.send(link_qr("r1", "n1"));

    assert_eq!(rig.next().await, status("pairing"));
    let mut first = None;
    for (issued_after, code) in [(0, "2@first"), (20, "2@second"), (40, "2@third")] {
        let (written, frame) = rig.events.recv().await.unwrap();
        assert_eq!(
            frame,
            json!({ "type": "qr", "id": "r1", "number": "n1", "code": code, "expires_in": 20 })
        );
        let first = *first.get_or_insert(written);
        assert_eq!((written - first).as_secs(), issued_after);
    }
    assert_eq!(rig.next().await, status("connected"));
    assert_eq!(rig.next().await, done("r1"));
    rig.shutdown().await;
}

#[tokio::test]
async fn link_code_sends_the_pairing_code() {
    let ttl = Duration::from_secs(160);
    let mut rig = Rig::start(FakeBackend::linking(&[("ABCD-EFGH", ttl, AT_ONCE)])).await;
    rig.send(json!({ "type": "link_code", "id": "r2", "number": "n1", "phone": "10000000000" }));

    assert_eq!(rig.next().await, status("pairing"));
    assert_eq!(
        rig.next().await,
        json!({ "type": "pair_code", "id": "r2", "number": "n1", "code": "ABCD-EFGH", "expires_in": 160 })
    );
    assert_eq!(rig.next().await, status("connected"));
    assert_eq!(rig.next().await, done("r2"));
    assert_eq!(
        rig.backend.calls(),
        [Call::LinkCode {
            number: "n1".into(),
            phone: "10000000000".into()
        }]
    );
    rig.shutdown().await;
}

#[tokio::test]
async fn a_backend_error_becomes_a_result_error() {
    for (error, want) in [
        (BackendError::NotLinked, "not_linked"),
        (BackendError::NotFound, "not_found"),
        (BackendError::Invalid, "invalid"),
        (BackendError::Rejected, "rejected"),
        (BackendError::RateLimited, "rate_limited"),
        (BackendError::CodeExpired, "failed"),
        (BackendError::Cancelled, "failed"),
        (BackendError::Unavailable, "failed"),
        (BackendError::Failed, "failed"),
    ] {
        let mut rig = Rig::start(FakeBackend::logging_out(Duration::ZERO, Err(error))).await;
        rig.send(logout("r3"));
        assert_eq!(rig.next().await, failed("r3", "n1", want));
        rig.shutdown().await;
    }
}

#[tokio::test]
async fn a_failed_link_never_reports_connected() {
    let mut rig = Rig::start(FakeBackend::linking(&[("", QR_TTL, AT_ONCE)])).await;
    for id in ["r4", "r5"] {
        rig.send(link_qr(id, "n1"));
        assert_eq!(rig.next().await, status("pairing"));
        assert_eq!(rig.next().await, failed(id, "n1", "failed"));
    }
    rig.shutdown().await;
}

#[tokio::test]
async fn a_backend_that_panics_fails_the_command_only() {
    let mut rig = Rig::start(FakeBackend::linking(&[("2@code", QR_TTL, Then::Panics)])).await;
    for id in ["r1", "r2"] {
        rig.send(link_qr(id, "n1"));
        assert_eq!(rig.next().await, status("pairing"));
        assert_eq!(rig.next().await["type"], "qr");
        assert_eq!(rig.next().await, failed(id, "n1", "failed"));
    }
    rig.send(logout("r3"));
    assert_eq!(rig.next().await, done("r3"));
    rig.shutdown().await;
}

#[tokio::test]
async fn an_event_that_is_too_large_does_not_stop_the_loop() {
    let mut rig = Rig::start(idle()).await;
    let event = json!({ "type": "msg", "text": "a".repeat(MAX_FRAME_BYTES) });
    assert_eq!(
        rig.engine.deliver("n1", "e1", &event).await,
        Err(Unconfirmed::NotSent(FrameError::TooLarge))
    );
    rig.send(logout("r1"));
    assert_eq!(rig.next().await, done("r1"));
    rig.shutdown().await;
}

#[tokio::test]
async fn a_number_has_one_link_or_logout_at_a_time() {
    let mut rig = Rig::start(FakeBackend::linking(&[(
        "2@code",
        HANGS / 10,
        Then::Expires,
    )]))
    .await;
    rig.send(link_qr("r5", "n1"));
    assert_eq!(rig.next().await, status("pairing"));
    assert_eq!(rig.next().await["type"], "qr");

    rig.send(link_qr("r6", "n1"));
    assert_eq!(rig.next().await, failed("r6", "n1", "rejected"));
    assert_eq!(rig.backend.calls().len(), 1);

    rig.send(link_qr("r7", "n2"));
    assert_eq!(rig.next().await["number"], "n2");
    assert_eq!(rig.next().await["id"], "r7");
    rig.shutdown().await;
}

#[tokio::test]
async fn a_number_has_one_logout_at_a_time() {
    let mut rig = Rig::start(FakeBackend::logging_out(HANGS, Ok(()))).await;
    rig.send(logout("r5"));
    rig.send(logout("r6"));
    assert_eq!(rig.next().await, failed("r6", "n1", "rejected"));
    assert_eq!(rig.backend.calls().len(), 1);
    rig.shutdown().await;
}

#[tokio::test]
async fn a_logout_cancels_the_link_that_still_runs() {
    let codes = [("2@code", HANGS / 10, Then::Expires)];
    let mut rig = Rig::start(FakeBackend::linking(&codes)).await;
    rig.send(link_qr("r5", "n1"));
    assert_eq!(rig.next().await, status("pairing"));
    assert_eq!(rig.next().await["type"], "qr");

    rig.send(logout("r6"));
    assert_eq!(rig.next().await, failed("r5", "n1", "failed"));
    assert_eq!(rig.next().await, done("r6"));
    assert_eq!(rig.backend.cancelled(), 1);
    let number = || "n1".to_owned();
    let calls = [
        Call::LinkQr { number: number() },
        Call::Logout { number: number() },
    ];
    assert_eq!(rig.backend.calls(), calls);

    // The number is free for another command.
    rig.send(logout("r7"));
    assert_eq!(rig.next().await, done("r7"));
    rig.shutdown().await;
}

#[tokio::test]
async fn too_many_commands_are_rate_limited() {
    let mut rig = Rig::start(FakeBackend::logging_out(HANGS, Ok(()))).await;
    for index in 0..MAX_IN_FLIGHT {
        rig.send(logout_of(&format!("r{index}"), &format!("n{index}")));
    }
    rig.send(logout_of("more", "new"));
    assert_eq!(rig.next().await, failed("more", "new", "rate_limited"));
    rig.send(link_qr("link", "new"));
    assert_eq!(rig.next().await, failed("link", "new", "rate_limited"));
    assert_eq!(rig.backend.calls().len(), MAX_IN_FLIGHT);
    rig.shutdown().await;
}

#[tokio::test]
async fn a_finished_command_makes_room() {
    let mut rig = Rig::start(FakeBackend::logging_out(Duration::ZERO, Ok(()))).await;
    for index in 0..=MAX_IN_FLIGHT {
        let id = format!("r{index}");
        rig.send(logout(&id));
        assert_eq!(rig.next().await, done(&id));
    }
    rig.shutdown().await;
}

fn chat_commands() -> [Value; 5] {
    let chat = "123@s.whatsapp.net";
    [
        json!({ "type": "send", "chat": chat, "text": "hi" }),
        json!({ "type": "revoke", "chat": chat, "message": "ABC" }),
        json!({ "type": "typing", "chat": chat, "state": "composing" }),
        json!({
            "type": "history_request", "chat": chat, "before": "ABC",
            "before_at": 1_700_000_000_000_i64, "before_from_me": false, "count": 5
        }),
        json!({ "type": "download", "ref": "ab12", "path": "/data/a.part" }),
    ]
    .map(|mut command| {
        command["id"] = "r8".into();
        command["number"] = "n1".into();
        command
    })
}

#[tokio::test]
async fn a_command_for_a_chat_goes_to_the_backend() {
    let mut rig = Rig::start(idle()).await;
    for command in chat_commands() {
        let sends = command["type"] == "send";
        rig.send(command);
        let mut want = done("r8");
        if sends {
            want["message"] = "SENT1".into();
        }
        assert_eq!(rig.next().await, want);
    }
    writeln!(
        rig.input,
        r#"{{"type":"send","id":"r9","number":"n1","chat":"1@g.us","text":"cut \ud83d"}}"#
    )
    .unwrap();
    assert_eq!(rig.next().await["ok"], true);
    let chat = || "123@s.whatsapp.net".to_owned();
    assert_eq!(
        rig.backend.calls(),
        [
            Call::Send {
                chat: chat(),
                text: "hi".into()
            },
            Call::Revoke {
                chat: chat(),
                message: "ABC".into()
            },
            Call::Typing {
                chat: chat(),
                composing: true
            },
            Call::HistoryRequest {
                chat: chat(),
                before: "ABC".into(),
                count: 5
            },
            Call::Download {
                reference: "ab12".into(),
                path: "/data/a.part".into()
            },
            Call::Send {
                chat: "1@g.us".into(),
                text: "cut \u{fffd}".into()
            },
        ]
    );
    rig.shutdown().await;
}

#[tokio::test]
async fn a_failed_command_for_a_chat_has_no_message_id() {
    for (error, code) in [
        (BackendError::NotLinked, "not_linked"),
        (BackendError::TooLarge, "too_large"),
    ] {
        let mut rig = Rig::start(FakeBackend::chatting(Duration::ZERO, Err(error))).await;
        for command in chat_commands() {
            rig.send(command);
            assert_eq!(rig.next().await, failed("r8", "n1", code));
        }
        rig.shutdown().await;
    }
}

#[tokio::test]
async fn commands_for_a_chat_run_together_up_to_the_limit() {
    let mut rig = Rig::start(FakeBackend::chatting(HANGS, Ok(()))).await;
    let [send, ..] = chat_commands();
    for _ in 0..=MAX_IN_FLIGHT {
        rig.send(send.clone());
    }
    assert_eq!(rig.next().await, failed("r8", "n1", "rate_limited"));
    assert_eq!(rig.backend.calls().len(), MAX_IN_FLIGHT);
    let backend = Arc::clone(&rig.backend);
    rig.shutdown().await;
    assert_eq!(backend.cancelled(), MAX_IN_FLIGHT);
}

#[tokio::test]
async fn the_backend_reports_events_until_the_engine_stops() {
    let mut rig = Rig::start(idle()).await;
    // The engine reads commands only after the backend has started.
    rig.send(logout("r1"));
    assert_eq!(rig.next().await, done("r1"));
    rig.backend.events().unwrap().emit(&Event::Outdated);
    assert_eq!(rig.next().await, json!({ "type": "outdated" }));
    let backend = Arc::clone(&rig.backend);
    rig.shutdown().await;
    assert!(backend.events().is_none());
}

#[tokio::test]
async fn a_broken_frame_ends_the_loop_before_the_backend() {
    for broken in [
        r#"{"type":"link_qr","id":"r1"}"#,
        r#"{"type":"link_qr","id":"r1","number":"n1","extra":1}"#,
        r#"{"type":"link_code","id":"r1","number":"n1","phone":"+10000000000"}"#,
        r#"{"type":"logout","id":"r1","number":null}"#,
        r#"{"type":"logout","id":"r1","number":"n 1"}"#,
        r#"{"type":"unknown"}"#,
        "nonsense",
    ] {
        let mut rig = Rig::start(idle()).await;
        writeln!(rig.input, "{broken}\n{}", logout("r2")).unwrap();
        assert_eq!(
            rig.served.await.unwrap(),
            Err(FrameError::Invalid),
            "{broken}"
        );
        assert_eq!(rig.backend.calls(), [], "{broken}");
        assert!(rig.events.try_recv().is_err(), "{broken}");
    }
}

#[tokio::test]
async fn the_end_of_the_input_stops_the_loop() {
    let rig = Rig::start(idle()).await;
    drop(rig.input);
    assert_eq!(rig.served.await.unwrap(), Ok(()));
}

#[tokio::test]
async fn shutdown_cancels_commands_and_deliveries() {
    let mut rig = Rig::start(FakeBackend::logging_out(HANGS, Ok(()))).await;
    let delivery = tokio::spawn({
        let engine = Arc::clone(&rig.engine);
        async move { engine.deliver("n1", "e1", &json!({ "type": "msg" })).await }
    });
    assert_eq!(rig.next().await["type"], "msg");
    rig.send(logout("r10"));
    let backend = Arc::clone(&rig.backend);
    rig.shutdown().await;
    assert_eq!(backend.calls().len(), 1);
    assert_eq!(backend.cancelled(), 1);
    assert_eq!(delivery.await.unwrap(), Err(Unconfirmed::Stopped));
}

#[tokio::test]
async fn a_failed_write_ends_the_loop() {
    let mut rig = Rig::start(FakeBackend::logging_out(HANGS, Ok(()))).await;
    rig.send(logout("r11"));
    rig.send(json!({ "type": "typing", "id": "r12", "number": "n1", "chat": "1@g.us", "state": "paused" }));
    assert_eq!(rig.next().await["id"], "r12");

    drop(rig.events);
    let result = rig
        .engine
        .deliver("n1", "e1", &json!({ "type": "msg" }))
        .await;
    assert_eq!(result, Err(Unconfirmed::NotSent(FrameError::Write)));
    // The input is still open.
    assert_eq!(rig.served.await.unwrap(), Err(FrameError::Write));
    drop(rig.input);
}

#[tokio::test]
async fn only_the_stored_answer_confirms_a_message() {
    for (outcome, want) in [
        ("stored", Some(Ok(()))),
        ("duplicate", Some(Ok(()))),
        ("discarded", Some(Ok(()))),
        ("failed", Some(Err(Unconfirmed::NotStored))),
        // Not in the contract, so it ends the loop.
        ("maybe", None),
    ] {
        // A command that hangs does not hold back the answer.
        let mut rig = Rig::start(FakeBackend::logging_out(HANGS, Ok(()))).await;
        rig.send(logout("r13"));
        let event = json!({ "type": "msg", "number": "n1", "eid": "e1" });
        let delivery = tokio::spawn({
            let (engine, event) = (Arc::clone(&rig.engine), event.clone());
            async move { engine.deliver("n1", "e1", &event).await }
        });
        assert_eq!(rig.next().await, event);
        rig.send(json!({ "type": "stored", "number": "n1", "event": "e2", "outcome": "stored" }));
        rig.send(json!({ "type": "stored", "number": "n1", "event": "e1", "outcome": outcome }));
        let result = delivery.await.unwrap();
        match want {
            Some(want) => {
                assert_eq!(result, want, "{outcome}");
                rig.shutdown().await;
            }
            None => {
                assert_eq!(result, Err(Unconfirmed::Stopped));
                assert_eq!(rig.served.await.unwrap(), Err(FrameError::Invalid));
            }
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_silent_server_does_not_confirm_a_message() {
    let rig = Rig::start(idle()).await;
    let start = Instant::now();
    let result = rig
        .engine
        .deliver("n1", "e1", &json!({ "type": "msg" }))
        .await;
    assert_eq!(result, Err(Unconfirmed::Timeout));
    assert_eq!(start.elapsed(), Duration::from_secs(10));
}

#[test]
fn the_binary_speaks_the_contract_without_a_client() {
    let start = || {
        Command::new(env!("CARGO_BIN_EXE_seira-wa"))
            .env_remove("SEIRA_WA_DATA_DIR")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap()
    };
    let hello = "{\"type\":\"hello\",\"version\":1}\n";

    let mut child = start();
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let mut answers = String::new();
    writeln!(
        input,
        r#"{{"type":"send","id":"r1","number":"n1","chat":"1@g.us","text":"private"}}"#
    )
    .unwrap();
    // The end of the process cancels a command that still runs.
    for _ in 0..2 {
        output.read_line(&mut answers).unwrap();
    }
    writeln!(input, r#"{{"type":"shutdown"}}"#).unwrap();
    output.read_to_string(&mut answers).unwrap();
    let end = child.wait_with_output().unwrap();
    let refused = r#"{"type":"result","id":"r1","number":"n1","ok":false,"error":"failed"}"#;
    assert_eq!(answers, format!("{hello}{refused}\n"));
    assert_eq!((end.status.code(), end.stderr), (Some(0), Vec::new()));

    let mut child = start();
    let mut input = child.stdin.take().unwrap();
    input.write_all(b"{\"type\":\"private\"}\n").unwrap();
    drop(input);
    let end = child.wait_with_output().unwrap();
    assert_eq!(end.status.code(), Some(1));
    assert_eq!(String::from_utf8(end.stdout).unwrap(), hello);
    let stderr = String::from_utf8(end.stderr).unwrap();
    assert_eq!(stderr.trim_end(), "seira-wa: invalid stdio frame");
}

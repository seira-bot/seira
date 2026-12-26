//! The helper process with a linked number, between a WhatsApp server and a Seira server that are both
//! in this process.
#![allow(clippy::field_reassign_with_default)]

#[expect(dead_code, reason = "tests/client.rs uses the rest")]
mod whatsapp;

use std::collections::HashSet;
use std::fs;
use std::io::{self, BufReader, PipeWriter, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use diesel::connection::SimpleConnection;
use diesel::{Connection, RunQueryDsl, SqliteConnection};
use seira_wa::backend::Backend;
use seira_wa::client::{ClientBackend, Network};
use seira_wa::engine::Engine;
use seira_wa::stdio::FrameError;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::{Instant, sleep, timeout};
use tokio_util::sync::CancellationToken;
use whatsapp::person::Person;
use whatsapp::{DEVICE, Dial, SignOut, Uploads, WhatsApp, attribute};
use whatsapp_rust::bytes::Bytes;
use whatsapp_rust::handshake::NoiseCertPolicy;
use whatsapp_rust::protobuf::Message as _;
use whatsapp_rust::wacore::poll::{compute_option_hash, encrypt_poll_vote_with_secret};
use whatsapp_rust::wacore_binary::Node;
use whatsapp_rust::waproto::whatsapp as wa;
use whatsapp_rust::waproto::whatsapp::message::protocol_message::Type;
use whatsapp_rust::{ClientOptions, NodeBuilder};

const ANN: &str = "10000000002@s.whatsapp.net";
/// The phone of the linked account.
const OWN: &str = "10000000000@s.whatsapp.net";
const NEWS: &str = "120363000000000002@newsletter";
const PATIENCE: Duration = Duration::from_secs(20);
/// Long enough for something that must not happen.
const SOON: Duration = Duration::from_millis(500);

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

/// The helper process. The test is the Seira server.
struct Helper {
    input: PipeWriter,
    events: mpsc::UnboundedReceiver<Value>,
    served: JoinHandle<Result<(), FrameError>>,
}

impl Helper {
    async fn start(rig: &Rig) -> Self {
        let mut helper = Self::without_numbers(rig).await;
        helper.has(&["n1"]);
        helper
    }

    async fn without_numbers(rig: &Rig) -> Self {
        let (reader, input) = io::pipe().unwrap();
        let (sender, events) = mpsc::unbounded_channel();
        let engine = Engine::start(Arc::new(rig.open().await), Output(sender)).unwrap();
        let served = tokio::spawn(async move { engine.serve(BufReader::new(reader)).await });
        Self {
            input,
            events,
            served,
        }
    }

    /// Tells the helper every number that the server has.
    fn has(&mut self, numbers: &[&str]) {
        self.send(json!({ "type": "numbers", "numbers": numbers }));
    }

    fn send(&mut self, frame: Value) {
        writeln!(self.input, "{frame}").unwrap();
    }

    /// Skips events until one that `wanted` accepts.
    async fn wait(&mut self, wanted: impl Fn(&Value) -> bool) -> Value {
        let next = async {
            loop {
                let event = self.events.recv().await.expect("the helper ended");
                if wanted(&event) {
                    return event;
                }
            }
        };
        timeout(PATIENCE, next).await.expect("no such event")
    }

    async fn event(&mut self, kind: &str) -> Value {
        self.wait(|event| event["type"] == kind).await
    }

    async fn status(&mut self, state: &str) {
        self.wait(|event| event["type"] == "status" && event["state"] == state)
            .await;
    }

    fn answer(&mut self, event: &Value, outcome: &str) {
        self.send(json!({
            "type": "stored", "number": event["number"], "event": event["eid"], "outcome": outcome
        }));
    }

    async fn run(&mut self, mut command: Value) -> Value {
        command["id"] = "r1".into();
        command["number"] = "n1".into();
        self.send(command);
        self.event("result").await
    }

    async fn shutdown(mut self) {
        self.send(json!({ "type": "shutdown" }));
        assert_eq!(self.served.await.unwrap(), Ok(()));
    }
}

struct Rig {
    server: Arc<WhatsApp>,
    uploads: Arc<Uploads>,
    folder: TempDir,
}

impl Rig {
    /// A number that was linked before the helper starts.
    async fn linked() -> Self {
        let rig = Self {
            server: WhatsApp::start(&["ref"]),
            uploads: Arc::default(),
            folder: TempDir::new().unwrap(),
        };
        let scan = |code: seira_wa::backend::Code| rig.server.scan(code.value());
        let backend = rig.open().await;
        let linked = backend.link_qr(CancellationToken::new(), "n1", scan).await;
        assert_eq!(linked, Ok(()));
        rig
    }

    async fn open(&self) -> ClientBackend {
        let mut options = ClientOptions::default();
        options.override_version = Some((2, 3000, 1));
        options.noise_cert_policy = NoiseCertPolicy::DangerSkipCertChainVerify;
        let network = Network {
            transport: Arc::new(Dial(Arc::clone(&self.server))),
            http: Arc::clone(&self.uploads) as _,
            options,
        };
        ClientBackend::open(self.folder.path(), network)
            .await
            .unwrap()
    }

    /// How many rows the session store has in `table`.
    fn rows(&self, table: &str) -> i64 {
        #[derive(diesel::QueryableByName)]
        struct Count {
            #[diesel(sql_type = diesel::sql_types::BigInt)]
            count: i64,
        }
        let count = diesel::sql_query(format!("SELECT COUNT(*) AS count FROM {table}"));
        count.get_result::<Count>(&mut self.store()).unwrap().count
    }

    fn store(&self) -> SqliteConnection {
        let file = self.folder.path().join("session.db");
        let mut store = SqliteConnection::establish(file.to_str().unwrap()).unwrap();
        store.batch_execute("PRAGMA busy_timeout = 5000").unwrap();
        store
    }

    /// The stanzas with this tag that the client sent.
    fn sent(&self, tag: &str) -> Vec<Node> {
        let mut sent = self.server.received();
        sent.retain(|node| node.tag == tag);
        sent
    }

    /// If a file of the helper has this text.
    fn holds(&self, text: &str) -> bool {
        loop {
            let files: io::Result<Vec<_>> = fs::read_dir(self.folder.path())
                .unwrap()
                .map(|file| fs::read(file.unwrap().path()))
                .collect();
            match files {
                Ok(files) => {
                    return files.iter().any(|bytes| {
                        bytes
                            .windows(text.len())
                            .any(|part| part == text.as_bytes())
                    });
                }
                // SQLite moved its write-ahead log into the database, which may already be read. Start again.
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => panic!("{error}"),
            }
        }
    }

    /// Waits until the client has ended its connection.
    async fn disconnected(&self) {
        let disconnected = async {
            while self.server.is_connected() {
                sleep(Duration::from_millis(20)).await;
            }
        };
        timeout(3 * PATIENCE, disconnected)
            .await
            .expect("still connected");
    }

    async fn confirmed(&self, id: &str) {
        let confirmed = async {
            while !self.server.is_confirmed(id) {
                sleep(Duration::from_millis(20)).await;
            }
        };
        timeout(PATIENCE, confirmed).await.expect("not confirmed");
    }
}

/// Lets time pass at once. It works only on a runtime with one thread.
async fn skip(time: Duration) {
    tokio::time::pause();
    tokio::time::advance(time).await;
    tokio::time::resume();
}

fn words(text: &str) -> wa::Message {
    let mut message = wa::Message::default();
    message.conversation = Some(text.into());
    message
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_number_is_connected_again_after_a_break() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    let mut helper = Helper::start(&rig).await;
    let account = helper.event("account").await;
    let own: Vec<_> = account["addresses"].as_array().unwrap().iter().collect();
    assert!(
        !own.is_empty()
            && own
                .iter()
                .all(|address| !address.as_str().unwrap().contains(':'))
    );
    helper.status("connected").await;
    for id in ["A1", "A2"] {
        let before = rig.server.connections();
        rig.server.cut();
        helper.status("disconnected").await;
        helper.status("connected").await;
        assert_eq!(rig.server.connections(), before + 1);
        rig.server.write(&ann, id, &words("hi")).await;
        let message = helper.event("msg").await;
        assert_eq!(message["message"]["id"], id);
        helper.answer(&message, "stored");
        rig.confirmed(id).await;
    }

    let before = rig.server.connections();
    helper.shutdown().await;
    sleep(SOON).await;
    assert_eq!(rig.server.connections(), before);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_is_confirmed_only_after_the_server_stored_it() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;

    rig.server.write(&ann, "A1", &words("hi")).await;
    let first = helper.event("msg").await;
    assert_eq!(first["source"], "live");
    assert_eq!(first["message"]["text"], "hi");
    assert_eq!(first["message"]["sender"], ANN);
    sleep(SOON).await;
    assert!(!rig.server.is_confirmed("A1"));
    helper.answer(&first, "failed");
    sleep(SOON).await;
    assert!(!rig.server.is_confirmed("A1"));

    // WhatsApp sends it again on the next connection.
    rig.server.cut();
    let second = helper.event("msg").await;
    assert_eq!(second["message"], first["message"]);
    assert_ne!(second["eid"], first["eid"]);
    // The process ends before the answer.
    helper.shutdown().await;
    assert!(!rig.server.is_confirmed("A1"));

    let mut helper = Helper::start(&rig).await;
    let third = helper.event("msg").await;
    assert_eq!(third["message"], first["message"]);
    helper.answer(&third, "stored");
    rig.confirmed("A1").await;
    helper.shutdown().await;
}

#[tokio::test]
async fn a_message_without_an_answer_in_10_seconds_stays_unconfirmed() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    rig.server.write(&ann, "A1", &words("hi")).await;
    let first = helper.event("msg").await;
    skip(Duration::from_secs(10)).await;
    sleep(SOON).await;
    // The answer comes too late.
    helper.answer(&first, "stored");
    sleep(SOON).await;
    assert!(!rig.server.is_confirmed("A1"));

    skip(Duration::from_secs(30)).await;
    let second = helper.event("msg").await;
    assert_eq!(second["message"], first["message"]);
    helper.answer(&second, "stored");
    rig.confirmed("A1").await;
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn no_file_and_no_log_has_the_text_of_a_message() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    let (received, sent) = ("the roses need water", "I water them today");

    rig.server.write(&ann, "A1", &words(received)).await;
    let first = helper.event("msg").await;
    assert_eq!(first["message"]["text"], received);
    // The client keeps it until the server has it.
    assert_eq!(rig.rows("pending_inbound_messages"), 1);
    assert!(!rig.holds(received));
    helper.answer(&first, "failed");
    let answer = helper
        .run(json!({ "type": "send", "chat": ANN, "text": sent, "message": "3EB0AB12" }))
        .await;
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(answer["message"], "3EB0AB12");
    assert_eq!(rig.rows("sent_messages"), 1);
    assert!(!rig.holds(sent));
    helper.shutdown().await;
    assert_eq!(rig.rows("pending_inbound_messages"), 1);
    assert!(!rig.holds(received) && !rig.holds(sent));

    // Another process can still read it.
    let mut helper = Helper::start(&rig).await;
    let second = helper.event("msg").await;
    assert_eq!(second["message"], first["message"]);
    helper.answer(&second, "stored");
    rig.confirmed("A1").await;
    let deleted = async {
        while rig.rows("pending_inbound_messages") > 0 {
            sleep(Duration::from_millis(20)).await;
        }
    };
    timeout(PATIENCE, deleted).await.expect("still kept");
    helper.shutdown().await;
    assert!(!rig.holds(received) && !rig.holds(sent));
    // The client writes log lines, and nobody may listen to them.
    assert_eq!(log::max_level(), log::LevelFilter::Off);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_has_the_other_address_that_an_earlier_one_told() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    let lid = "20000000002@lid";
    for (id, told) in [("A1", Some(lid)), ("A2", None)] {
        rig.server.write_from(&ann, told, id, &words("hi")).await;
        let message = helper.event("msg").await;
        assert_eq!(message["message"]["id"], id);
        assert_eq!(message["message"]["sender"], ANN);
        assert_eq!(message["message"]["sender_alt"], lid);
        helper.answer(&message, "stored");
    }
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_of_the_phone_names_both_addresses_of_who_gets_it() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    let phone = rig.server.person(OWN).await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    // The envelope tells it, or an earlier message did.
    let (ben, ben_lid, lid) = (
        "10000000003@s.whatsapp.net",
        "20000000003@lid",
        "20000000002@lid",
    );
    rig.server
        .write_from(&ann, Some(lid), "A1", &words("hi"))
        .await;
    let message = helper.event("msg").await;
    assert_eq!(message["message"].get("chat_alt"), None);
    helper.answer(&message, "stored");
    for (id, to, told, other) in [
        ("P1", ben_lid, Some(ben), ben),
        ("P2", lid, None, ANN),
        ("P3", ANN, None, lid),
    ] {
        rig.server
            .write_own(&phone, to, told, id, &words("yes"))
            .await;
        let message = helper.event("msg").await;
        assert_eq!(message["message"]["id"], id);
        assert_eq!(message["message"]["from_me"], true);
        assert_eq!(message["message"]["chat"], to);
        assert_eq!(message["message"]["chat_alt"], other);
        helper.answer(&message, "stored");
    }
    // Also in the old chats that the phone sends.
    for (id, from_me, other) in [("OLD1", true, json!(lid)), ("OLD2", false, Value::Null)] {
        let old = history("any", id, from_me);
        rig.server.write(&phone, &format!("H{id}"), &old).await;
        let old = helper.event("history").await;
        assert_eq!(old["messages"][0]["id"], id);
        assert_eq!(old["messages"][0]["chat_alt"], other);
        helper.answer(&old, "stored");
    }
    helper.shutdown().await;
}

fn key(id: &str) -> wa::MessageKey {
    let mut key = wa::MessageKey::default();
    key.id = Some(id.into());
    key.from_me = Some(true);
    key
}

fn poll(secret: [u8; 32]) -> wa::Message {
    let mut poll = wa::message::PollCreationMessage::default();
    poll.name = Some("Lunch?".into());
    let mut option = wa::message::poll_creation_message::Option::default();
    option.option_name = Some("Rice".into());
    poll.options.push(option);
    let mut context = wa::MessageContextInfo::default();
    context.message_secret = Some(secret.to_vec());
    let mut message = wa::Message::default();
    message.poll_creation_message_v3 = Some(poll).into();
    message.message_context_info = Some(context).into();
    message
}

fn reaction(to: &str) -> wa::Message {
    let mut reaction = wa::message::ReactionMessage::default();
    reaction.key = Some(key(to)).into();
    reaction.text = Some("x".into());
    let mut message = wa::Message::default();
    message.reaction_message = Some(reaction).into();
    message
}

/// A vote of Ann in a poll of Ann.
fn vote(poll: &str, secret: [u8; 32]) -> wa::Message {
    let rice = [compute_option_hash("Rice").to_vec()];
    let (payload, iv) = encrypt_poll_vote_with_secret(&rice, &secret, poll, ANN, ANN).unwrap();
    let mut vote = wa::message::PollEncValue::default();
    vote.enc_payload = Some(payload);
    vote.enc_iv = Some(iv.to_vec());
    let mut update = wa::message::PollUpdateMessage::default();
    update.poll_creation_message_key = Some(key(poll)).into();
    update.vote = Some(vote).into();
    let mut message = wa::Message::default();
    message.poll_update_message = Some(update).into();
    message
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reaction_and_a_vote_are_confirmed_only_after_the_server_stored_them() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    let (secret, lid) = ([7; 32], "20000000002@lid");
    let told = Some(lid);
    rig.server.write_from(&ann, told, "P1", &poll(secret)).await;
    let message = helper.event("msg").await;
    assert_eq!(message["message"]["id"], "P1");
    helper.answer(&message, "stored");

    rig.server.write(&ann, "R1", &reaction("P1")).await;
    let reaction = helper.event("reaction").await;
    assert_eq!(reaction["message"], "P1");
    assert_eq!(reaction["sender"], ANN);
    assert_eq!(reaction["sender_alt"], lid);
    sleep(SOON).await;
    assert!(!rig.server.is_confirmed("R1"));
    helper.answer(&reaction, "stored");
    rig.confirmed("R1").await;

    rig.server.write(&ann, "V1", &vote("P1", secret)).await;
    let vote = helper.event("poll_vote").await;
    assert_eq!(vote["poll"], "P1");
    assert_eq!(vote["voter"], ANN);
    assert_eq!(vote["voter_alt"], lid);
    assert_eq!(vote["options"].as_array().unwrap().len(), 1);
    sleep(SOON).await;
    assert!(!rig.server.is_confirmed("V1"));
    helper.answer(&vote, "stored");
    rig.confirmed("V1").await;
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_vote_in_an_unknown_poll_does_not_stay_unconfirmed() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    rig.server.write(&ann, "V1", &vote("P1", [7; 32])).await;
    rig.confirmed("V1").await;
    rig.server.write(&ann, "A1", &words("hi")).await;
    let next = helper.wait(|event| event.get("eid").is_some()).await;
    assert_eq!(next["message"]["id"], "A1");
    helper.answer(&next, "stored");
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn many_votes_in_unknown_polls_hold_up_the_others_only_once() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    let ben = rig.server.person("10000000003@s.whatsapp.net").await;
    for id in 0..20 {
        let vote = vote("P1", [7; 32]);
        rig.server
            .write_offline(&ann, &format!("V{id}"), &vote)
            .await;
    }
    rig.server.write_offline(&ben, "B1", &words("hi")).await;
    let started = Instant::now();
    let mut helper = Helper::start(&rig).await;
    let message = helper.event("msg").await;
    assert_eq!(message["message"]["id"], "B1");
    assert!(started.elapsed() < Duration::from_secs(8));
    helper.answer(&message, "stored");
    // One receipt confirms all of them, and it has the first id.
    rig.confirmed("V0").await;
    rig.confirmed("B1").await;
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reaction_or_a_vote_that_was_not_stored_stays_unconfirmed() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    rig.server.write(&ann, "P1", &poll([7; 32])).await;
    let message = helper.event("msg").await;
    helper.answer(&message, "stored");
    for (id, kind, content) in [
        ("R1", "reaction", reaction("P1")),
        ("V1", "poll_vote", vote("P1", [7; 32])),
    ] {
        rig.server.write(&ann, id, &content).await;
        let event = helper.event(kind).await;
        helper.answer(&event, "failed");
        sleep(SOON).await;
        assert!(!rig.server.is_confirmed(id), "{kind}");
    }
    helper.shutdown().await;
}

#[tokio::test]
async fn a_message_that_was_not_stored_makes_a_new_connection_after_a_pause() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    let before = rig.server.connections();
    rig.server.write(&ann, "A1", &words("hi")).await;
    let first = helper.event("msg").await;
    helper.answer(&first, "failed");
    sleep(SOON).await;
    assert_eq!(rig.server.connections(), before);
    skip(Duration::from_secs(30)).await;
    let second = helper.event("msg").await;
    assert_eq!(second["message"], first["message"]);
    assert_eq!(rig.server.connections(), before + 1);
    helper.answer(&second, "stored");
    rig.confirmed("A1").await;
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_text_goes_to_one_chat() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    let mut helper = Helper::start(&rig).await;

    let unknown = json!({ "type": "send", "id": "r0", "number": "n2", "chat": ANN, "text": "hi" });
    helper.send(unknown);
    assert_eq!(helper.event("result").await["error"], "not_linked");
    for chat in ["status@broadcast", "1700000000@broadcast"] {
        let refused = helper.run(json!({ "type": "send", "chat": chat, "text": "hi" }));
        assert_eq!(refused.await["error"], "invalid");
    }
    assert!(rig.sent("message").is_empty());

    let sent = helper
        .run(json!({ "type": "send", "chat": ANN, "text": "hi" }))
        .await;
    assert_eq!(sent["ok"], true, "{sent}");
    let answer = helper
        .run(json!({
            "type": "send", "chat": ANN, "text": "yes", "quoted": "A1", "quoted_sender": ANN
        }))
        .await;
    assert_eq!(answer["ok"], true, "{answer}");

    let messages = rig.sent("message");
    assert_eq!(messages.len(), 2);
    for (message, result) in messages.iter().zip([&sent, &answer]) {
        assert_eq!(attribute(message, "to").as_deref(), Some(ANN));
        assert_eq!(
            attribute(message, "id").as_deref(),
            result["message"].as_str()
        );
    }
    let device = DEVICE.parse().unwrap();
    let first = ann.decrypt(&device, &messages[0]).await;
    assert_eq!(text_of(&first), Some("hi"));
    let second = ann.decrypt(&device, &messages[1]).await;
    assert_eq!(text_of(&second), Some("yes"));
    let context = second.extended_text_message.as_option().unwrap();
    let context = context.context_info.as_option().unwrap();
    assert_eq!(context.stanza_id.as_deref(), Some("A1"));
    assert_eq!(context.participant.as_deref(), Some(ANN));
    helper.shutdown().await;
}

fn text_of(message: &wa::Message) -> Option<&str> {
    let extended = || message.extended_text_message.as_option()?.text.as_deref();
    message.conversation.as_deref().or_else(extended)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_is_uploaded_and_sent() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    let mut helper = Helper::start(&rig).await;
    let file = rig.folder.path().join("garden.png");
    fs::write(&file, b"synthetic picture").unwrap();
    let send = |path: &Path| {
        json!({
            "type": "send", "chat": ANN, "text": "the garden",
            "media": { "path": path, "mime": "image/png" }
        })
    };
    let missing = helper.run(send(&rig.folder.path().join("other"))).await;
    assert_eq!(missing["error"], "invalid");
    let folder = helper.run(send(rig.folder.path())).await;
    assert_eq!(folder["error"], "invalid");

    let sent = helper.run(send(&file)).await;
    assert_eq!(sent["ok"], true, "{sent}");
    let uploads = rig.uploads.files.lock().unwrap().clone();
    assert_eq!(uploads.len(), 1);
    // WhatsApp gets the file only in encrypted form.
    assert!(!uploads[0].windows(9).any(|part| part == b"synthetic"));
    let messages = rig.sent("message");
    let message = ann.decrypt(&DEVICE.parse().unwrap(), &messages[0]).await;
    let image = message.image_message.as_option().unwrap();
    assert_eq!(image.caption.as_deref(), Some("the garden"));
    assert_eq!(image.mimetype.as_deref(), Some("image/png"));
    assert_eq!(image.file_length, Some(17));
    assert_eq!(image.direct_path.as_deref(), Some("/file"));
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_is_downloaded_into_a_file_that_exists() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    let garden = rig.folder.path().join("garden.png");
    fs::write(&garden, b"synthetic picture").unwrap();
    let send = json!({
        "type": "send", "chat": ANN, "media": { "path": garden, "mime": "image/png" }
    });
    assert_eq!(helper.run(send).await["ok"], true);
    let encrypted = rig.uploads.files.lock().unwrap()[0].clone();
    let sent = rig.sent("message");
    let message = ann.decrypt(&DEVICE.parse().unwrap(), &sent[0]).await;

    let mut large = message.clone();
    let image = large.image_message.as_option_mut().unwrap();
    image.file_length = Some((16 << 20) + 1);
    let mut handles = Vec::new();
    for (id, message) in [("A1", &message), ("A2", &large)] {
        rig.server.write(&ann, id, message).await;
        let event = helper.event("msg").await;
        helper.answer(&event, "stored");
        let handle = event["message"]["media"]["ref"].as_str();
        handles.push(handle.unwrap().to_owned());
    }
    let [handle, large] = &handles[..] else {
        panic!("not two handles");
    };
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("a.part");
    let download = |handle: &str| json!({ "type": "download", "ref": handle, "path": path });
    let serve = |status, bytes: &Bytes| {
        *rig.uploads.served.lock().unwrap() = Some((status, bytes.clone()));
    };

    // The file is not there, so no new one comes.
    serve(200, &encrypted);
    let missing = helper.run(download(handle)).await;
    assert_eq!(missing["error"], "invalid");
    assert!(!path.exists());
    assert!(rig.uploads.asked.lock().unwrap().is_empty());

    fs::write(&path, b"").unwrap();
    let saved = helper.run(download(handle)).await;
    assert_eq!(saved["ok"], true, "{saved}");
    assert_eq!(fs::read(&path).unwrap(), b"synthetic picture");
    let asked = rig.uploads.asked.lock().unwrap().clone();
    assert!(asked[0].starts_with("https://media.invalid/file"));

    let mut changed = encrypted.to_vec();
    changed[0] ^= 1;
    for (status, bytes, error) in [
        (404, Bytes::new(), "not_found"),
        (410, Bytes::new(), "not_found"),
        (500, Bytes::new(), "failed"),
        (200, changed.into(), "failed"),
        // More bytes than the sender said, and than the limit.
        (200, vec![7; (17 << 20) + 10].into(), "too_large"),
    ] {
        fs::write(&path, b"").unwrap();
        serve(status, &bytes);
        assert_eq!(helper.run(download(handle)).await["error"], error);
        assert_eq!(fs::read(&path).unwrap(), b"", "{status}");
    }
    let asked = rig.uploads.asked.lock().unwrap().len();
    assert_eq!(helper.run(download(large)).await["error"], "too_large");
    assert_eq!(helper.run(download("ab12")).await["error"], "not_found");
    assert_eq!(rig.uploads.asked.lock().unwrap().len(), asked);
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_two_files_are_uploaded_at_once() {
    let rig = Rig::linked().await;
    rig.server.person(ANN).await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    let file = rig.folder.path().join("garden.png");
    fs::write(&file, b"synthetic picture").unwrap();
    for id in 0..5 {
        helper.send(json!({
            "type": "send", "id": format!("r{id}"), "number": "n1", "chat": ANN,
            "media": { "path": file, "mime": "image/png" }
        }));
    }
    for _ in 0..5 {
        assert_eq!(helper.event("result").await["ok"], true);
    }
    assert_eq!(rig.uploads.files.lock().unwrap().len(), 5);
    assert_eq!(rig.uploads.most.load(Ordering::SeqCst), 2);
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_is_deleted_for_everyone() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    let mut helper = Helper::start(&rig).await;
    let deleted = helper
        .run(json!({ "type": "revoke", "chat": ANN, "message": "OLD1" }))
        .await;
    assert_eq!(deleted["ok"], true, "{deleted}");
    let messages = rig.sent("message");
    assert_eq!(attribute(&messages[0], "edit").as_deref(), Some("7"));
    let message = ann.decrypt(&DEVICE.parse().unwrap(), &messages[0]).await;
    let protocol = message.protocol_message.as_option().unwrap();
    assert_eq!(protocol.r#type, Some(Type::REVOKE));
    let key = protocol.key.as_option().unwrap();
    assert_eq!(key.id.as_deref(), Some("OLD1"));
    assert_eq!(key.from_me, Some(true));
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn typing_is_shown_and_cleared() {
    let rig = Rig::linked().await;
    let mut helper = Helper::start(&rig).await;
    for state in ["composing", "paused"] {
        let shown = helper
            .run(json!({ "type": "typing", "chat": ANN, "state": state }))
            .await;
        assert_eq!(shown["ok"], true, "{shown}");
        let sent = rig.sent("chatstate");
        let sent = sent.last().unwrap();
        assert_eq!(attribute(sent, "to").as_deref(), Some(ANN));
        assert!(sent.get_optional_child(state).is_some());
    }
    helper.shutdown().await;
}

/// The phone answers a request with one old message of Ann.
fn old_messages(request: &str, id: &str) -> wa::Message {
    history(request, id, false)
}

fn history(request: &str, id: &str, from_me: bool) -> wa::Message {
    let mut key = wa::MessageKey::default();
    key.id = Some(id.into());
    key.from_me = Some(from_me);
    key.remote_jid = Some(ANN.into());
    let mut old = wa::WebMessageInfo::default();
    old.key = key.into();
    old.message = Some(words("long ago")).into();
    old.message_timestamp = Some(1_600_000_000);
    let mut entry = wa::HistorySyncMsg::default();
    entry.message = Some(old).into();
    let mut chat = wa::Conversation::default();
    chat.id = ANN.into();
    chat.messages = vec![entry];
    let mut history = wa::HistorySync::default();
    history.sync_type = wa::history_sync::HistorySyncType::ON_DEMAND;
    history.conversations = vec![chat];

    let mut offer = wa::message::HistorySyncNotification::default();
    offer.sync_type = Some(wa::message::HistorySyncType::ON_DEMAND);
    offer.chunk_order = Some(1);
    offer.progress = Some(100);
    offer.peer_data_request_session_id = Some(request.into());
    offer.initial_hist_bootstrap_inline_payload = Some(zlib(&history.encode_to_vec()));
    let mut protocol = wa::message::ProtocolMessage::default();
    protocol.r#type = Some(Type::HISTORY_SYNC_NOTIFICATION);
    protocol.history_sync_notification = Some(offer).into();
    let mut message = wa::Message::default();
    message.protocol_message = Some(protocol).into();
    message
}

/// Zlib data without compression, which every reader of zlib accepts.
fn zlib(data: &[u8]) -> Vec<u8> {
    let length = u16::try_from(data.len()).unwrap();
    let (mut a, mut b) = (1u32, 0u32);
    for byte in data {
        a = (a + u32::from(*byte)) % 65521;
        b = (b + a) % 65521;
    }
    let mut zlib = vec![0x78, 0x01, 1];
    zlib.extend(length.to_le_bytes());
    zlib.extend((!length).to_le_bytes());
    zlib.extend(data);
    zlib.extend((b << 16 | a).to_be_bytes());
    zlib
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn requested_history_is_kept_until_the_server_stored_it() {
    let rig = Rig::linked().await;
    let phone = rig.server.person("10000000000@s.whatsapp.net").await;
    let lid = rig.server.person("100000000000001@lid").await;
    let mut helper = Helper::start(&rig).await;
    let asked = helper
        .run(json!({
            "type": "history_request", "chat": ANN, "before": "OLD1",
            "before_at": 1_700_000_000_000_i64, "before_from_me": false, "count": 5
        }))
        .await;
    assert_eq!(asked["ok"], true, "{asked}");

    let messages = rig.sent("message");
    let to = attribute(&messages[0], "to").unwrap();
    let asked: &Person = if to.ends_with("@lid") { &lid } else { &phone };
    let question = asked.decrypt(&DEVICE.parse().unwrap(), &messages[0]).await;
    let question = question.protocol_message.as_option().unwrap();
    let question = question
        .peer_data_operation_request_message
        .as_option()
        .unwrap();
    let question = question.history_sync_on_demand_request.as_option().unwrap();
    assert_eq!(question.chat_jid.as_deref(), Some(ANN));
    assert_eq!(question.oldest_msg_id.as_deref(), Some("OLD1"));
    assert_eq!(question.oldest_msg_timestamp_ms, Some(1_700_000_000_000));
    assert_eq!(question.on_demand_msg_count, Some(5));

    let request = attribute(&messages[0], "id").unwrap();
    rig.server
        .write(&phone, "H1", &old_messages(&request, "OLD0"))
        .await;
    let first = helper.event("history").await;
    assert_eq!(first["id"], "r1");
    assert_eq!(first["messages"][0]["id"], "OLD0");
    assert_eq!(first["messages"][0]["text"], "long ago");
    helper.answer(&first, "failed");
    sleep(SOON).await;
    assert_eq!(rig.rows("seira_history"), 1);
    assert!(!rig.holds("long ago"));

    // The phone offers it once, so the helper reads its own copy again.
    rig.server.cut();
    let second = helper.event("history").await;
    assert_eq!(second["messages"], first["messages"]);
    helper.answer(&second, "stored");
    // An answer to a request that nobody here knows is still not the import after linking.
    rig.server
        .write(&phone, "H2", &old_messages("UNKNOWN", "OLD2"))
        .await;
    let late = helper.event("history").await;
    assert_eq!(late["messages"][0]["id"], "OLD2");
    assert!(late["id"].is_string() && late["id"] != "r1", "{late}");
    helper.answer(&late, "stored");
    let released = async {
        while rig.rows("seira_history") > 0 {
            sleep(Duration::from_millis(20)).await;
        }
    };
    timeout(PATIENCE, released).await.expect("still kept");
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_part_of_the_history_is_given_up_only_after_its_own_tries() {
    let rig = Rig::linked().await;
    let phone = rig.server.person("10000000000@s.whatsapp.net").await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    for (offer, message) in [("H1", "OLD1"), ("H2", "OLD2")] {
        rig.server
            .write(&phone, offer, &old_messages("none", message))
            .await;
        let history = helper.event("history").await;
        assert_eq!(history["messages"][0]["id"], message);
        helper.answer(&history, "failed");
    }
    sleep(SOON).await;
    helper.shutdown().await;
    rig.server.forget_waiting();
    assert_eq!(rig.rows("seira_history"), 2);
    let mut store = rig.store();
    store
        .batch_execute("UPDATE seira_history SET tries = 9")
        .unwrap();
    drop(store);

    // The process ends while the server has the first part, so the second one keeps its tries.
    let mut helper = Helper::start(&rig).await;
    let first = helper.event("history").await;
    assert_eq!(first["messages"][0]["id"], "OLD1");
    helper.shutdown().await;
    assert_eq!(rig.rows("seira_history WHERE id = 'H1' AND tries = 10"), 1);
    assert_eq!(rig.rows("seira_history WHERE id = 'H2' AND tries = 9"), 1);

    let mut helper = Helper::start(&rig).await;
    let second = helper.event("history").await;
    assert_eq!(second["messages"][0]["id"], "OLD2");
    assert_eq!(rig.rows("seira_history WHERE id = 'H1'"), 0);
    helper.answer(&second, "stored");
    let released = async {
        while rig.rows("seira_history") > 0 {
            sleep(Duration::from_millis(20)).await;
        }
    };
    timeout(PATIENCE, released).await.expect("still kept");
    helper.shutdown().await;
}

fn post(reactions: u32) -> Node {
    let reaction = NodeBuilder::new("reaction")
        .attr("code", "\u{1F44D}")
        .attr("count", reactions)
        .build();
    NodeBuilder::new("message")
        .attr("id", "P1")
        .attr("server_id", "42")
        .attr("t", "1700000000")
        .attr("type", "text")
        .children([
            NodeBuilder::new("plaintext")
                .bytes(words("news").encode_to_vec())
                .build(),
            NodeBuilder::new("reactions").children([reaction]).build(),
        ])
        .build()
}

#[tokio::test]
async fn channel_posts_are_read_again_after_a_start_and_a_break() {
    let rig = Rig::linked().await;
    rig.server.add_channel(json!({
        "id": NEWS,
        "thread_metadata": { "name": { "text": "Garden news" } },
        "viewer_metadata": { "role": "SUBSCRIBER" }
    }));
    rig.server.set_posts(vec![post(3)]);
    let mut helper = Helper::start(&rig).await;
    let title = helper.event("newsletter").await;
    assert_eq!(title["title"], "Garden news");
    helper.answer(&title, "stored");
    let first = helper.event("newsletter").await;
    assert_eq!(first["post"]["id"], "P1");
    assert_eq!(first["post"]["text"], "news");
    let thumbs = |count| json!([{ "emoji": "\u{1F44D}", "count": count }]);
    assert_eq!(first["reactions"], thumbs(3));
    helper.answer(&first, "stored");

    rig.server.set_posts(vec![post(8)]);
    rig.server.cut();
    helper.status("connected").await;
    // The reads have a pause between them.
    sleep(SOON).await;
    assert!(helper.events.try_recv().is_err());
    skip(Duration::from_secs(60)).await;
    let title = helper.event("newsletter").await;
    helper.answer(&title, "stored");
    let second = helper.event("newsletter").await;
    assert_eq!(second["post"], first["post"]);
    assert_eq!(second["reactions"], thumbs(8));
    helper.answer(&second, "stored");
    helper.shutdown().await;
}

fn conflict(kind: &str) -> Node {
    let conflict = NodeBuilder::new("conflict").attr("type", kind).build();
    NodeBuilder::new("stream:error")
        .attr("code", "401")
        .children([conflict])
        .build()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_device_that_the_person_removed_loses_its_keys() {
    let rig = Rig::linked().await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    let before = rig.server.connections();
    rig.server.send(conflict("device_removed"));
    helper.status("logged_out").await;
    assert_eq!(rig.rows("device"), 0);
    assert_eq!(rig.rows("seira_numbers"), 0);
    assert_eq!(rig.server.connections(), before);
    let sent = helper
        .run(json!({ "type": "send", "chat": ANN, "text": "hi" }))
        .await;
    assert_eq!(sent["error"], "not_linked");
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_logout_while_the_device_is_being_removed_succeeds() {
    let rig = Rig::linked().await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    let before = rig.server.connections();
    // Nobody else can write to the store, so the keys stay until the logout waits for their end.
    let mut store = rig.store();
    store.batch_execute("BEGIN IMMEDIATE").unwrap();
    rig.server.send(conflict("device_removed"));
    helper.status("disconnected").await;
    helper.send(json!({ "type": "logout", "id": "r1", "number": "n1" }));
    sleep(SOON).await;
    store.batch_execute("ROLLBACK").unwrap();
    let logout = helper.event("result").await;
    assert_eq!(logout["ok"], true, "{logout}");
    assert_eq!(rig.rows("device"), 0);
    assert_eq!(rig.server.connections(), before);
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_that_whatsapp_ended_is_not_opened_again_at_once() {
    let rig = Rig::linked().await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    let before = rig.server.connections();
    rig.server.send(conflict("replaced"));
    helper.status("disconnected").await;
    sleep(Duration::from_secs(5)).await;
    assert_eq!(rig.server.connections(), before);
    // The device is still linked.
    assert_eq!(rig.rows("seira_numbers"), 1);
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_new_link_connects_and_a_logout_ends_it() {
    let rig = Rig {
        server: WhatsApp::start(&["ref"]),
        uploads: Arc::default(),
        folder: TempDir::new().unwrap(),
    };
    let mut helper = Helper::start(&rig).await;
    helper.send(json!({ "type": "link_qr", "id": "r1", "number": "n1" }));
    let qr = helper.event("qr").await;
    rig.server.scan(qr["code"].as_str().unwrap());
    // The server knows whose phone it is before it hears that the number is linked, and before anything arrives.
    let first = helper
        .wait(|event| {
            ["account", "result", "msg", "history"].contains(&event["type"].as_str().unwrap())
        })
        .await;
    assert_eq!(first["type"], "account", "{first}");
    let linked = helper.event("result").await;
    assert_eq!(linked["ok"], true, "{linked}");
    let ann = rig.server.person(ANN).await;
    rig.server.write(&ann, "A1", &words("hi")).await;
    let message = helper.event("msg").await;
    helper.answer(&message, "stored");
    rig.confirmed("A1").await;

    let logout = helper.run(json!({ "type": "logout" })).await;
    assert_eq!(logout["ok"], true, "{logout}");
    assert_eq!(rig.server.sign_outs(), 1);
    assert_eq!(rig.rows("seira_numbers"), 0);
    let before = rig.server.connections();
    sleep(SOON).await;
    assert_eq!(rig.server.connections(), before);
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_the_numbers_of_the_server_are_connected() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    rig.server.write_offline(&ann, "A1", &words("hi")).await;
    let before = rig.server.connections();
    let mut helper = Helper::without_numbers(&rig).await;
    sleep(SOON).await;
    helper.has(&["n2"]);
    sleep(SOON).await;
    assert_eq!(rig.server.connections(), before);

    helper.has(&["n2", "n1"]);
    let message = helper.event("msg").await;
    assert_eq!(message["message"]["id"], "A1");
    helper.answer(&message, "stored");
    rig.confirmed("A1").await;

    // The server removed the number.
    helper.has(&["n2"]);
    rig.disconnected().await;
    let before = rig.server.connections();
    rig.server.write_offline(&ann, "A2", &words("hi")).await;
    sleep(SOON).await;
    assert_eq!(rig.server.connections(), before);
    assert!(!rig.server.is_confirmed("A2"));

    helper.has(&["n1"]);
    let message = helper.event("msg").await;
    assert_eq!(message["message"]["id"], "A2");
    helper.answer(&message, "stored");
    rig.confirmed("A2").await;
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_number_without_keys_is_signed_out() {
    let rig = Rig::linked().await;
    let mut helper = Helper::without_numbers(&rig).await;
    helper.has(&["n1", "n2"]);
    let status = helper.wait(|event| event["state"] == "logged_out").await;
    assert_eq!(status["number"], "n2");
    helper.status("connected").await;
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_removed_number_does_not_come_back_after_a_failed_logout() {
    let rig = Rig::linked().await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    rig.server.on_sign_out(SignOut::Refuse);
    helper.has(&[]);
    let logout = helper.run(json!({ "type": "logout" })).await;
    assert_eq!(logout["ok"], false, "{logout}");
    // The keys stay for the next try, and no connection does.
    assert_eq!(rig.rows("seira_numbers"), 1);
    let before = rig.server.connections();
    sleep(SOON).await;
    assert_eq!(rig.server.connections(), before);

    rig.server.on_sign_out(SignOut::Accept);
    let logout = helper.run(json!({ "type": "logout" })).await;
    assert_eq!(logout["ok"], true, "{logout}");
    assert_eq!(rig.rows("seira_numbers"), 0);
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn no_second_client_begins_while_a_number_signs_out() {
    let rig = Rig::linked().await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    // WhatsApp does not answer, so the sign-out takes some seconds.
    rig.server.on_sign_out(SignOut::Ignore);
    let before = rig.server.connections();
    helper.send(json!({ "type": "logout", "id": "r1", "number": "n1" }));
    let asked = async {
        while rig.server.sign_outs() == 0 {
            sleep(Duration::from_millis(20)).await;
        }
    };
    timeout(PATIENCE, asked).await.expect("did not ask");
    // This command connects a number that the server has and that is not connected.
    helper.send(json!({
        "type": "typing", "id": "r2", "number": "n1", "chat": ANN, "state": "composing"
    }));
    sleep(2 * SOON).await;
    assert_eq!(rig.server.connections(), before);
    let logout = helper.event("result").await;
    assert_eq!(
        (&logout["id"], &logout["ok"]),
        (&json!("r1"), &json!(false))
    );
    helper.shutdown().await;
}

#[tokio::test]
async fn a_server_that_is_too_slow_gets_everything_after_a_new_connection() {
    let rig = Rig::linked().await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    // More than the helper keeps for a server that answers none of these posts for a minute.
    for id in ["B1", "B2", "B3", "B4", "B5", "B6"] {
        rig.server.deliver(channel_post(id));
    }
    helper.event("newsletter").await;
    let ids: Vec<String> = (0..5500).map(|id| format!("R{id}")).collect();
    let (fit, rest) = ids.split_at(5100);
    for (index, ids) in fit.chunks(100).enumerate() {
        if index == 50 {
            // The reports after this one still wait when the queue ends.
            rig.server.deliver(channel_post("B7"));
        }
        for id in ids {
            rig.server.deliver(receipt(id));
        }
        rig.confirmed(&ids[99]).await;
    }
    for id in rest {
        rig.server.deliver(receipt(id));
    }
    rig.disconnected().await;

    let mut reported = HashSet::new();
    let mut limit = PATIENCE;
    while let Ok(event) = timeout(limit, helper.wait(|event| event["type"] != "account")).await {
        match event["type"].as_str().unwrap() {
            "newsletter" => {
                sleep(SOON).await;
                helper.answer(&event, "stored");
            }
            "receipt" => {
                reported.insert(event["ids"][0].as_str().unwrap().to_owned());
            }
            _ if event["state"] == "disconnected" => limit = 4 * SOON,
            _ => {}
        }
    }
    // The session is over, so no confirmation follows any more.
    let confirmed: Vec<_> = ids
        .iter()
        .filter(|id| rig.server.is_confirmed(id))
        .collect();
    assert!(confirmed.len() < ids.len());
    for id in &confirmed {
        assert!(reported.contains(*id), "{id} is confirmed and lost");
    }

    // WhatsApp sends all that have no confirmation. The ones that the server has would only make this slow.
    rig.server.forget_waiting();
    for id in ids.iter().filter(|id| !reported.contains(*id)) {
        rig.server.leave_waiting(receipt(id));
    }
    let before = rig.server.connections();
    while rig.server.connections() == before {
        skip(Duration::from_secs(10)).await;
        sleep(Duration::from_millis(50)).await;
    }
    while reported.len() < ids.len() {
        let event = helper.event("receipt").await;
        reported.insert(event["ids"][0].as_str().unwrap().to_owned());
    }
    helper.shutdown().await;
}

/// The client confirms a notice also when the session store and the queue have no place for it.
async fn a_notice_without_a_place_comes_later(store_works_again: bool) {
    let rig = Rig::linked().await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    let refuse = "CREATE TRIGGER full BEFORE INSERT ON seira_kept
        BEGIN SELECT RAISE(ABORT, 'full'); END";
    rig.store().batch_execute(refuse).unwrap();
    for id in ["B1", "B2", "B3", "B4", "B5", "B6"] {
        rig.server.deliver(channel_post(id));
    }
    helper.event("newsletter").await;
    let fit: Vec<String> = (0..5000).map(|id| format!("R{id}")).collect();
    for ids in fit.chunks(100) {
        for id in ids {
            rig.server.deliver(receipt(id));
        }
        rig.confirmed(&ids[99]).await;
    }
    let notices: Vec<String> = (0..200).map(|id| format!("U{id}")).collect();
    for id in &notices {
        rig.server.deliver(withheld(id, Some("view_once")));
    }
    rig.disconnected().await;
    if store_works_again {
        rig.store().batch_execute("DROP TRIGGER full").unwrap();
    }

    let first = notices_until_quiet(&mut helper, PATIENCE).await;
    let confirmed: Vec<_> = notices
        .iter()
        .filter(|id| rig.server.is_confirmed(id))
        .collect();
    // What comes now, comes from the helper.
    rig.server.forget_waiting();
    let before = rig.server.connections();
    while rig.server.connections() == before {
        skip(Duration::from_secs(10)).await;
        sleep(Duration::from_millis(50)).await;
    }
    let second = notices_until_quiet(&mut helper, 4 * SOON).await;
    assert!(!second.is_empty());
    for id in confirmed {
        assert!(
            first.contains(id) || second.contains(id),
            "{id} is confirmed and lost"
        );
    }
    helper.shutdown().await;
}

/// Answers every event, and gives the ids of the messages. It waits for the first event for the time `first`.
async fn notices_until_quiet(helper: &mut Helper, first: Duration) -> HashSet<String> {
    let mut ids = HashSet::new();
    let mut limit = first;
    while let Ok(event) = timeout(limit, helper.wait(|event| event["type"] != "account")).await {
        match event["type"].as_str().unwrap() {
            "newsletter" => helper.answer(&event, "stored"),
            "msg" => {
                ids.insert(event["message"]["id"].as_str().unwrap().to_owned());
                helper.answer(&event, "stored");
            }
            _ if event["state"] == "disconnected" => limit = 4 * SOON,
            _ => {}
        }
    }
    ids
}

#[tokio::test]
async fn a_notice_without_a_place_comes_from_the_store_when_that_works_again() {
    a_notice_without_a_place_comes_later(true).await;
}

#[tokio::test]
async fn a_notice_without_a_place_comes_on_the_next_connection() {
    a_notice_without_a_place_comes_later(false).await;
}

fn now() -> u64 {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    now.unwrap().as_secs()
}

/// Ann got a message of the number.
fn receipt(id: &str) -> Node {
    NodeBuilder::new("receipt")
        .attr("from", ANN)
        .attr("id", id)
        .attr("t", "1700000000")
        .build()
}

/// A post of a channel that comes like a message.
fn channel_post(id: &str) -> Node {
    let content = NodeBuilder::new("plaintext")
        .bytes(words("news").encode_to_vec())
        .build();
    NodeBuilder::new("message")
        .attr("from", NEWS)
        .attr("id", id)
        .attr("server_id", "42")
        .attr("t", "1700000000")
        .attr("type", "text")
        .children([content])
        .build()
}

/// A stanza that says that this device does not get the message.
fn withheld(id: &str, kind: Option<&'static str>) -> Node {
    withheld_at(id, kind, now())
}

fn withheld_at(id: &str, kind: Option<&'static str>, at: u64) -> Node {
    let mut unavailable = NodeBuilder::new("unavailable");
    if let Some(kind) = kind {
        unavailable = unavailable.attr("type", kind);
    }
    NodeBuilder::new("message")
        .attr("from", ANN)
        .attr("id", id)
        .attr("t", at.to_string())
        .attr("type", "text")
        .children([unavailable.build()])
        .build()
}

/// The phone answers the request for a message of Ann. Without the `message` it cannot read it either.
fn copy(request: &str, id: &str, message: Option<wa::Message>) -> wa::Message {
    use wa::message::peer_data_operation_request_response_message::PeerDataOperationResult;
    use wa::message::peer_data_operation_request_response_message::peer_data_operation_result::PlaceholderMessageResendResponse;
    let mut key = key(id);
    key.from_me = Some(false);
    key.remote_jid = Some(ANN.into());
    let mut found = wa::WebMessageInfo::default();
    found.key = key.into();
    found.message = message.into();
    found.message_timestamp = Some(now());
    let mut resend = PlaceholderMessageResendResponse::default();
    resend.web_message_info_bytes = Some(found.encode_to_vec());
    let mut result = PeerDataOperationResult::default();
    result.placeholder_message_resend_response = Some(resend).into();
    let mut response = wa::message::PeerDataOperationRequestResponseMessage::default();
    response.stanza_id = Some(request.into());
    response.peer_data_operation_result = vec![result];
    let mut protocol = wa::message::ProtocolMessage::default();
    protocol.r#type = Some(Type::PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE);
    protocol.peer_data_operation_request_response_message = Some(response).into();
    let mut message = wa::Message::default();
    message.protocol_message = Some(protocol).into();
    message
}

const PHONE: &str = "10000000000@s.whatsapp.net";
const COPIED: &str = "the roses need water";

/// WhatsApp withholds a message of Ann, and the phone answers the request for it.
async fn answer_of_the_phone(rig: &Rig, phone: &Person, id: &str, message: Option<wa::Message>) {
    let before = rig.sent("message").len();
    rig.server.deliver(withheld(id, None));
    let asked = async {
        loop {
            if let Some(question) = rig.sent("message").get(before) {
                return attribute(question, "id").unwrap();
            }
            sleep(Duration::from_millis(20)).await;
        }
    };
    let request = timeout(PATIENCE, asked).await.expect("did not ask");
    let copy = copy(&request, id, message);
    rig.server.write(phone, &format!("{id}-COPY"), &copy).await;
}

/// The two kinds of messages that the client confirms before the server has them.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Unrepeated {
    Notice,
    Copy,
}

impl Unrepeated {
    async fn arrive(self, rig: &Rig, phone: &Person, id: &str) {
        if self == Self::Notice {
            rig.server.deliver(withheld(id, Some("view_once")));
            return;
        }
        answer_of_the_phone(rig, phone, id, Some(words(COPIED))).await;
    }

    fn check(self, event: &Value, id: &str) {
        assert_eq!(event["source"], "live", "{self:?}");
        let message = &event["message"];
        assert_eq!(message["id"], id, "{self:?}");
        assert_eq!(message["sender"], ANN, "{self:?}");
        match self {
            Self::Notice => assert_eq!(message["kind"], "unsupported"),
            Self::Copy => assert_eq!(message["text"], COPIED),
        }
    }
}

async fn emptied(rig: &Rig, table: &str) {
    let emptied = async {
        while rig.rows(table) > 0 {
            sleep(Duration::from_millis(20)).await;
        }
    };
    timeout(PATIENCE, emptied).await.expect("not empty");
}

async fn released(rig: &Rig) {
    emptied(rig, "seira_kept").await;
}

/// It needs a runtime with one thread, for `skip`.
async fn comes_again_until_the_server_has_it(kind: Unrepeated) {
    let rig = Rig::linked().await;
    rig.server.person(ANN).await;
    let phone = rig.server.person(PHONE).await;
    rig.server.person("100000000000001@lid").await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;

    kind.arrive(&rig, &phone, "U1").await;
    let first = helper.event("msg").await;
    kind.check(&first, "U1");
    // WhatsApp has its confirmation and does not send it again.
    rig.confirmed("U1").await;
    rig.confirmed("U1-COPY").await;
    helper.answer(&first, "failed");
    sleep(SOON).await;
    assert_eq!(rig.rows("seira_kept"), 1);
    assert!(!rig.holds(COPIED));

    skip(Duration::from_secs(30)).await;
    let second = helper.event("msg").await;
    assert_eq!(second["message"], first["message"]);
    assert_ne!(second["eid"], first["eid"]);
    skip(Duration::from_secs(10)).await;
    sleep(SOON).await;
    // This answer comes too late.
    helper.answer(&second, "stored");
    sleep(SOON).await;
    assert_eq!(rig.rows("seira_kept"), 1);

    skip(Duration::from_secs(60)).await;
    let third = helper.event("msg").await;
    assert_eq!(third["message"], first["message"]);
    // The process ends before the answer.
    helper.shutdown().await;
    assert_eq!(rig.rows("seira_kept"), 1);
    assert!(!rig.holds(COPIED));

    let mut helper = Helper::start(&rig).await;
    let fourth = helper.event("msg").await;
    assert_eq!(fourth["message"], first["message"]);
    helper.answer(&fourth, "stored");
    released(&rig).await;
    helper.shutdown().await;
    assert!(!rig.holds(COPIED));
    assert_eq!(log::max_level(), log::LevelFilter::Off);
}

#[tokio::test]
async fn the_notice_of_a_message_comes_again_after_a_failure_a_timeout_and_a_restart() {
    comes_again_until_the_server_has_it(Unrepeated::Notice).await;
}

#[tokio::test]
async fn the_copy_from_the_phone_comes_again_after_a_failure_a_timeout_and_a_restart() {
    comes_again_until_the_server_has_it(Unrepeated::Copy).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_whatsapp_does_not_repeat_is_written_down_before_its_confirmation() {
    let rig = Rig::linked().await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    sleep(SOON).await;
    // Nobody else can write to the store.
    let mut store = rig.store();
    store.batch_execute("BEGIN IMMEDIATE").unwrap();
    rig.server.deliver(withheld("U1", Some("view_once")));
    sleep(SOON).await;
    assert!(!rig.server.is_confirmed("U1"));
    store.batch_execute("ROLLBACK").unwrap();
    rig.confirmed("U1").await;
    let message = helper.event("msg").await;
    assert_eq!(rig.rows("seira_kept"), 1);
    helper.answer(&message, "stored");
    released(&rig).await;
    helper.shutdown().await;
}

fn id_and_kind(event: &Value) -> [&str; 2] {
    let message = &event["message"];
    ["id", "kind"].map(|part| message[part].as_str().unwrap())
}

#[tokio::test]
async fn a_notice_that_the_server_never_takes_comes_again_but_ends_no_connection() {
    let rig = Rig::linked().await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    for id in ["U1", "U2"] {
        rig.server.deliver(withheld(id, Some("view_once")));
        let message = helper.event("msg").await;
        assert_eq!(message["message"]["id"], id);
        helper.answer(&message, "failed");
    }
    sleep(SOON).await;
    helper.shutdown().await;
    assert_eq!(rig.rows("seira_kept"), 2);
    let make_overdue = "UPDATE seira_kept SET tries = 10, kept_at = 0 WHERE place = 1";
    rig.store().batch_execute(make_overdue).unwrap();

    // The process ends while the server has the first one, so the second one keeps its tries.
    let mut helper = Helper::start(&rig).await;
    let first = helper.event("msg").await;
    assert_eq!(first["message"]["id"], "U1");
    helper.shutdown().await;
    assert_eq!(rig.rows("seira_kept WHERE tries = 11"), 1);
    assert_eq!(rig.rows("seira_kept WHERE tries = 1"), 1);

    let mut helper = Helper::start(&rig).await;
    let first = helper.event("msg").await;
    helper.answer(&first, "failed");
    let second = helper.event("msg").await;
    assert_eq!(second["message"]["id"], "U2");
    helper.answer(&second, "stored");
    sleep(SOON).await;
    let before = rig.server.connections();
    skip(Duration::from_secs(60)).await;
    sleep(SOON).await;
    assert_eq!(rig.server.connections(), before);
    assert_eq!(rig.rows("seira_kept"), 1);
    helper.shutdown().await;

    let mut helper = Helper::start(&rig).await;
    let first = helper.event("msg").await;
    assert_eq!(first["message"]["id"], "U1");
    helper.answer(&first, "stored");
    released(&rig).await;

    // A logout leaves nothing behind.
    rig.server.deliver(withheld("U3", Some("view_once")));
    let third = helper.event("msg").await;
    helper.answer(&third, "failed");
    let logout = helper.run(json!({ "type": "logout" })).await;
    assert_eq!(logout["ok"], true, "{logout}");
    assert_eq!(rig.rows("seira_kept"), 0);
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_notice_replaces_a_message_that_the_server_never_takes() {
    let rig = Rig::linked().await;
    rig.server.person(ANN).await;
    let phone = rig.server.person(PHONE).await;
    rig.server.person("100000000000001@lid").await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    Unrepeated::Copy.arrive(&rig, &phone, "U1").await;
    let message = helper.event("msg").await;
    helper.answer(&message, "failed");
    sleep(SOON).await;
    helper.shutdown().await;
    let make_overdue = "UPDATE seira_kept SET tries = 10, kept_at = 0";
    rig.store().batch_execute(make_overdue).unwrap();

    let mut helper = Helper::start(&rig).await;
    // The server may take it this time.
    let message = helper.event("msg").await;
    assert_eq!(id_and_kind(&message), ["U1", "text"]);
    helper.answer(&message, "failed");
    let notice = helper.event("msg").await;
    assert_eq!(id_and_kind(&notice), ["U1", "unsupported"]);
    helper.answer(&notice, "stored");
    released(&rig).await;
    helper.shutdown().await;
}

const TWO_WEEKS: u64 = 14 * 24 * 60 * 60;
const WAIT: Duration = Duration::from_secs(2 * 60);

/// The ways in which a message never reaches this device.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Lost {
    /// The client does not ask the phone for it.
    TooOld,
    /// The phone does not have it either.
    NotFound,
    /// The client asked the sender as often as it can, and the phone does not answer.
    Unreadable,
}

impl Lost {
    async fn arrive(self, rig: &Rig, ann: &Person, phone: &Person) {
        match self {
            Self::TooOld => {
                let old = withheld_at("L1", None, now() - TWO_WEEKS - 60);
                rig.server.deliver(old);
                rig.confirmed("L1").await;
                assert!(rig.sent("message").is_empty());
            }
            Self::NotFound => answer_of_the_phone(rig, phone, "L1", None).await,
            Self::Unreadable => {
                for count in 0..7 {
                    rig.server.write_damaged(ann, "L1", now(), count).await;
                    rig.confirmed("L1").await;
                }
                let is_retry = |node: &&Node| attribute(node, "type").as_deref() == Some("retry");
                assert_eq!(rig.sent("receipt").iter().filter(is_retry).count(), 5);
                assert_eq!(rig.sent("message").len(), 1, "the phone was asked once");
            }
        }
    }
}

/// It needs a runtime with one thread, for `skip`.
async fn a_lost_message_has_a_notice(lost: Lost) {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    let phone = rig.server.person(PHONE).await;
    rig.server.person("100000000000001@lid").await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    lost.arrive(&rig, &ann, &phone).await;
    if lost == Lost::Unreadable {
        sleep(SOON).await;
        assert!(helper.events.try_recv().is_err(), "too early");
        skip(WAIT).await;
    }
    let first = helper.event("msg").await;
    assert_eq!(id_and_kind(&first), ["L1", "unsupported"]);
    assert_eq!(first["message"]["chat"], ANN);
    assert_eq!(first["message"]["sender"], ANN);
    helper.answer(&first, "failed");
    sleep(SOON).await;

    skip(Duration::from_secs(30)).await;
    let second = helper.event("msg").await;
    assert_eq!(second["message"], first["message"]);
    // The process ends before the answer.
    helper.shutdown().await;
    let mut helper = Helper::start(&rig).await;
    let third = helper.event("msg").await;
    assert_eq!(third["message"], first["message"]);
    helper.answer(&third, "stored");
    released(&rig).await;
    assert_eq!(rig.rows("seira_awaited"), 0);

    // The names are the same, so the server puts it in the place of the notice.
    rig.server.write(&ann, "L1", &words(COPIED)).await;
    let late = helper.event("msg").await;
    assert_eq!(late["message"]["text"], COPIED);
    for name in ["id", "chat", "sender", "from_me"] {
        assert_eq!(late["message"][name], first["message"][name], "{name}");
    }
    helper.answer(&late, "stored");
    rig.confirmed("L1").await;
    skip(2 * WAIT).await;
    sleep(SOON).await;
    while let Ok(event) = helper.events.try_recv() {
        assert_ne!(event["type"], "msg", "{event}");
    }
    helper.shutdown().await;
}

#[tokio::test]
async fn a_message_that_is_too_old_to_ask_for_has_a_notice() {
    a_lost_message_has_a_notice(Lost::TooOld).await;
}

#[tokio::test]
async fn a_message_that_the_phone_does_not_have_has_a_notice() {
    a_lost_message_has_a_notice(Lost::NotFound).await;
}

#[tokio::test]
async fn a_message_that_stays_unreadable_has_a_notice() {
    a_lost_message_has_a_notice(Lost::Unreadable).await;
}

#[tokio::test]
async fn a_message_that_comes_in_time_has_no_notice() {
    let rig = Rig::linked().await;
    let ann = rig.server.person(ANN).await;
    rig.server.person(PHONE).await;
    rig.server.person("100000000000001@lid").await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    rig.server.write_damaged(&ann, "L1", now(), 0).await;
    rig.confirmed("L1").await;
    assert_eq!(rig.rows("seira_awaited"), 1);
    rig.server.write(&ann, "L1", &words(COPIED)).await;
    let message = helper.event("msg").await;
    assert_eq!(id_and_kind(&message), ["L1", "text"]);
    helper.answer(&message, "stored");
    emptied(&rig, "seira_awaited").await;
    skip(WAIT).await;
    sleep(SOON).await;
    assert!(helper.events.try_recv().is_err());
    assert_eq!(rig.rows("seira_kept"), 0);
    helper.shutdown().await;
}

#[tokio::test]
async fn a_wait_for_the_phone_goes_on_after_a_restart() {
    let rig = Rig::linked().await;
    rig.server.person(PHONE).await;
    rig.server.person("100000000000001@lid").await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    // The phone is asked and never answers.
    rig.server.deliver(withheld("L1", None));
    rig.confirmed("L1").await;
    helper.shutdown().await;
    assert_eq!(rig.rows("seira_awaited"), 1);
    assert_eq!(rig.rows("seira_kept"), 0);

    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    sleep(SOON).await;
    assert!(helper.events.try_recv().is_err());
    skip(WAIT).await;
    let notice = helper.event("msg").await;
    assert_eq!(id_and_kind(&notice), ["L1", "unsupported"]);
    helper.answer(&notice, "stored");
    released(&rig).await;
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_channel_post_that_arrives_as_a_message_reaches_the_server() {
    let rig = Rig::linked().await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    rig.server.deliver(channel_post("P1"));
    let news = helper.event("newsletter").await;
    assert_eq!(news["chat"], NEWS);
    assert_eq!(news["post"]["id"], "P1");
    assert_eq!(news["post"]["text"], "news");
    // It is read from the channel again, so nothing is kept.
    assert_eq!(rig.rows("seira_kept"), 0);
    helper.answer(&news, "stored");
    helper.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_that_cannot_be_kept_still_goes_to_the_server_once() {
    let rig = Rig::linked().await;
    let mut helper = Helper::start(&rig).await;
    helper.status("connected").await;
    sleep(SOON).await;
    let old = now() - TWO_WEEKS - 60;
    for (id, kind, at) in [("U1", Some("view_once"), now()), ("U2", None, old)] {
        let mut store = rig.store();
        store.batch_execute("BEGIN IMMEDIATE").unwrap();
        rig.server.deliver(withheld_at(id, kind, at));
        rig.confirmed(id).await;
        store.batch_execute("ROLLBACK").unwrap();
        let message = helper.event("msg").await;
        assert_eq!(id_and_kind(&message), [id, "unsupported"]);
        assert_eq!(rig.rows("seira_kept"), 0);
        helper.answer(&message, "stored");
    }
    // A notice that cannot wait comes at once.
    let mut store = rig.store();
    store
        .batch_execute(
            "CREATE TRIGGER full BEFORE INSERT ON seira_awaited
             BEGIN SELECT RAISE(ABORT, 'full'); END",
        )
        .unwrap();
    rig.server.deliver(withheld("U3", None));
    let message = helper.event("msg").await;
    assert_eq!(id_and_kind(&message), ["U3", "unsupported"]);
    helper.answer(&message, "stored");
    helper.shutdown().await;
}

/// Prints the memory of this process before and after `SEIRA_WA_NUMBERS` numbers connect. The WhatsApp server of the
/// tests runs in the same process, so the difference is a little more than what the helper needs.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "a measurement that a person runs with scripts/bench-whatsapp.ts"]
async fn memory_of_connected_numbers() {
    let count: usize = std::env::var("SEIRA_WA_NUMBERS").unwrap().parse().unwrap();
    let numbers: Vec<String> = (1..=count).map(|index| format!("n{index}")).collect();
    let rig = Rig {
        server: WhatsApp::start(&["ref"]),
        uploads: Arc::default(),
        folder: TempDir::new().unwrap(),
    };
    let backend = rig.open().await;
    for number in &numbers {
        let scan = |code: seira_wa::backend::Code| rig.server.scan(code.value());
        let linked = backend
            .link_qr(CancellationToken::new(), number, scan)
            .await;
        assert_eq!(linked, Ok(()));
    }
    drop(backend);

    let mut helper = Helper::without_numbers(&rig).await;
    sleep(Duration::from_secs(1)).await;
    let before = resident_kb();
    let connections = rig.server.connections();
    helper.has(&numbers.iter().map(String::as_str).collect::<Vec<_>>());
    let mut waiting: HashSet<&str> = numbers.iter().map(String::as_str).collect();
    while !waiting.is_empty() {
        let event = helper.event("status").await;
        if event["state"] == "connected" {
            waiting.remove(event["number"].as_str().unwrap());
        }
    }
    assert_eq!(rig.server.connections(), connections + count);
    sleep(Duration::from_secs(3)).await;
    let after = resident_kb();
    println!(
        "{}",
        json!({ "numbers": count, "beforeKb": before, "afterKb": after })
    );
    helper.shutdown().await;
}

#[cfg(target_os = "linux")]
fn resident_kb() -> u64 {
    let status = fs::read_to_string("/proc/self/status").unwrap();
    let line = status.lines().find(|line| line.starts_with("VmRSS:"));
    let size = line.unwrap().split_whitespace().nth(1).unwrap();
    size.parse().unwrap()
}

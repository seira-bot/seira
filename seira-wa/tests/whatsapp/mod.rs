//! A small WhatsApp server in this process. It speaks the encrypted protocol, but it has no network
//! and only synthetic data.

pub mod person;

use std::error::Error;
use std::io::Cursor;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use base64::Engine as _;
use base64::prelude::BASE64_STANDARD;
use whatsapp_rust::async_channel::{Receiver, Sender, unbounded};
use whatsapp_rust::async_trait;
use whatsapp_rust::bytes::{Bytes, BytesMut};
use whatsapp_rust::http::{HttpClient, HttpError, HttpRequest, HttpResponse};
use whatsapp_rust::protobuf::Message;
use whatsapp_rust::transport::{Transport, TransportError, TransportEvent, TransportFactory};
use whatsapp_rust::wacore::framing::encode_frame;
use whatsapp_rust::wacore::handshake::{NoiseCipher, NoiseHandshake};
use whatsapp_rust::wacore::libsignal::crypto::hmac_sha256_two_part;
use whatsapp_rust::wacore::libsignal::protocol::KeyPair;
use whatsapp_rust::wacore::net::StreamingHttpResponse;
use whatsapp_rust::wacore_binary::consts::{NOISE_PATTERN_XX, WA_CONN_HEADER};
use whatsapp_rust::wacore_binary::{Node, NodeRef, marshal, util::unpack};
use whatsapp_rust::waproto::whatsapp as wa;
use whatsapp_rust::{Jid, NodeBuilder, OwnedNodeRef, Server as Host};

use person::{Person, Registration};

type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;

/// The address of the linked device, and of the phone that it belongs to.
pub const DEVICE: &str = "10000000000:1@s.whatsapp.net";

/// What the server does when a client signs out.
#[derive(Clone, Copy, PartialEq)]
pub enum SignOut {
    Accept,
    Refuse,
    Ignore,
}

/// The state that all connections share.
pub struct WhatsApp {
    state: Mutex<State>,
}

/// A stanza that the client did not confirm, with its id.
struct Waiting {
    id: Option<String>,
    node: Node,
}

impl From<Node> for Waiting {
    fn from(node: Node) -> Self {
        let id = attribute(&node, "id");
        Self { id, node }
    }
}

struct State {
    refs: Vec<String>,
    paired: bool,
    sign_out: SignOut,
    unreachable: bool,
    /// Answers a sign-in instead of `success`.
    refusal: Option<Node>,
    /// Never ends the offline messages, so a sign-in does not complete.
    stalled: bool,
    /// Sent at each sign-in, before the end of the offline messages.
    waiting: Vec<Waiting>,
    /// The keys of the device that last asked to be linked.
    registration: Option<Arc<Registration>>,
    people: Vec<Arc<Person>>,
    groups: Vec<Node>,
    channels: Vec<serde_json::Value>,
    posts: Vec<Node>,
    received: Vec<Node>,
    connections: usize,
    current: Option<Arc<Connection>>,
}

impl WhatsApp {
    pub fn start(refs: &[&str]) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(State {
                refs: refs.iter().map(|part| part.to_string()).collect(),
                paired: false,
                sign_out: SignOut::Accept,
                unreachable: false,
                refusal: None,
                stalled: false,
                waiting: Vec::new(),
                registration: None,
                people: Vec::new(),
                groups: Vec::new(),
                channels: Vec::new(),
                posts: Vec::new(),
                received: Vec::new(),
                connections: 0,
                current: None,
            }),
        })
    }

    pub fn on_sign_out(&self, sign_out: SignOut) {
        self.state().sign_out = sign_out;
    }

    pub fn set_unreachable(&self, unreachable: bool) {
        self.state().unreachable = unreachable;
    }

    pub fn refuse_sign_in(&self, refusal: Option<Node>) {
        self.state().refusal = refusal;
    }

    pub fn stall_sign_in(&self) {
        self.state().stalled = true;
    }

    /// How many times a client asked to remove its device.
    pub fn sign_outs(&self) -> usize {
        let received = self.received();
        let asks = |node: &&Node| node.get_optional_child("remove-companion-device").is_some();
        received.iter().filter(asks).count()
    }

    pub fn leave_waiting(&self, node: Node) {
        self.state().waiting.push(node.into());
    }

    /// Somebody whom the client can write to.
    pub async fn person(&self, address: &str) -> Arc<Person> {
        let person = Arc::new(Person::new(address).await);
        self.state().people.push(Arc::clone(&person));
        person
    }

    pub fn add_group(&self, group: Node) {
        self.state().groups.push(group);
    }

    pub fn add_channel(&self, channel: serde_json::Value) {
        self.state().channels.push(channel);
    }

    pub fn set_posts(&self, posts: Vec<Node>) {
        self.state().posts = posts;
    }

    /// Sends a stanza now, and again at each sign-in until the client confirms it.
    pub fn deliver(&self, node: Node) {
        let current = {
            let mut state = self.state();
            state.waiting.push(node.clone().into());
            state.current.clone()
        };
        if let Some(current) = current {
            let _ = current.reply(node);
        }
    }

    /// Sends an encrypted message from a person to the client, in a chat with that person.
    pub async fn write(&self, from: &Person, id: &str, message: &wa::Message) {
        self.write_from(from, None, id, message).await;
    }

    /// Like [`WhatsApp::write`], and the envelope also names the LID of the person.
    pub async fn write_from(
        &self,
        from: &Person,
        lid: Option<&str>,
        id: &str,
        message: &wa::Message,
    ) {
        let stanza = self.stanza(from, lid, id, message).await;
        self.deliver(stanza.build());
    }

    /// Sends what the phone of the account wrote to the person `to`, whose phone number the envelope can name.
    pub async fn write_own(
        &self,
        phone: &Person,
        to: &str,
        number: Option<&str>,
        id: &str,
        message: &wa::Message,
    ) {
        let mut sent = wa::message::DeviceSentMessage::default();
        sent.destination_jid = Some(to.into());
        sent.message = Some(message.clone()).into();
        let mut wrapped = wa::Message::default();
        wrapped.device_sent_message = Some(sent).into();
        let mut stanza = self.stanza(phone, None, id, &wrapped).await;
        stanza = stanza.attr("recipient", to);
        if let Some(number) = number {
            stanza = stanza.attr("peer_recipient_pn", number);
        }
        self.deliver(stanza.build());
    }

    /// Sends a message now that the client cannot decrypt. It is the try `count` of its sender.
    pub async fn write_damaged(&self, from: &Person, id: &str, at: u64, count: u8) {
        let registration = self.state().registration.clone().unwrap();
        let device = DEVICE.parse().unwrap();
        let message = wa::Message::default();
        let good = from.encrypt(&device, &registration, &message).await;
        let mut bytes = good.as_node_ref().content_bytes().unwrap().to_vec();
        *bytes.last_mut().unwrap() ^= 1;
        let mut damaged = NodeBuilder::new("enc")
            .attr("type", attribute(&good, "type").unwrap())
            .attr("v", "2")
            .bytes(bytes);
        if count > 0 {
            damaged = damaged.attr("count", count.to_string());
        }
        let stanza = NodeBuilder::new("message")
            .attr("from", from.jid.clone())
            .attr("id", id)
            .attr("t", at.to_string())
            .attr("type", "text");
        self.deliver(stanza.children([damaged.build()]).build());
    }

    /// Like [`WhatsApp::write`], for a client that is not connected.
    pub async fn write_offline(&self, from: &Person, id: &str, message: &wa::Message) {
        let stanza = self.stanza(from, None, id, message).await;
        self.leave_waiting(stanza.attr("offline", "1").build());
    }

    async fn stanza(
        &self,
        from: &Person,
        lid: Option<&str>,
        id: &str,
        message: &wa::Message,
    ) -> NodeBuilder {
        let registration = self.state().registration.clone().unwrap();
        let device = DEVICE.parse().unwrap();
        let encrypted = from.encrypt(&device, &registration, message).await;
        let mut stanza = NodeBuilder::new("message")
            .attr("from", from.jid.clone())
            .attr("id", id)
            .attr("t", "1700000000")
            .attr("type", "text");
        if let Some(lid) = lid {
            stanza = stanza.attr("sender_lid", lid);
        }
        stanza.children([encrypted])
    }

    /// Gives up on every stanza that the client did not confirm.
    pub fn forget_waiting(&self) {
        self.state().waiting.clear();
    }

    /// If the client has confirmed the stanza with this id.
    pub fn is_confirmed(&self, id: &str) -> bool {
        let waits = |waiting: &Waiting| waiting.id.as_deref() == Some(id);
        !self.state().waiting.iter().any(waits)
    }

    /// Ends the current connection, like a network that breaks.
    pub fn cut(&self) {
        if let Some(connection) = self.state().current.take() {
            connection.events.close();
        }
    }

    /// Sends a stanza to the client once.
    pub fn send(&self, node: Node) {
        let current = self.state().current.clone().unwrap();
        current.reply(node).unwrap();
    }

    pub fn received(&self) -> Vec<Node> {
        self.state().received.clone()
    }

    /// If the last connection of the client is still open.
    pub fn is_connected(&self) -> bool {
        let current = self.state().current.clone();
        current.is_some_and(|connection| !connection.events.is_closed())
    }

    pub fn connections(&self) -> usize {
        self.state().connections
    }

    /// The person scans the code with the phone.
    pub fn scan(&self, qr: &str) {
        self.pair(qr, |_| {});
    }

    /// A pairing that the client must refuse, because its secret is not the one in the code.
    pub fn scan_with_wrong_secret(&self, qr: &str) {
        self.pair(qr, |secret| secret[0] ^= 1);
    }

    fn pair(&self, qr: &str, change: impl FnOnce(&mut Vec<u8>)) {
        let parts: Vec<&str> = qr.split(',').collect();
        let identity = BASE64_STANDARD.decode(parts[2]).unwrap();
        let mut secret = BASE64_STANDARD.decode(parts[3]).unwrap();
        change(&mut secret);
        let connection = self.state().current.clone().unwrap();
        connection.reply(pair_success(&identity, &secret)).unwrap();
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }
}

fn pair_success(identity: &[u8], secret: &[u8]) -> Node {
    let account = KeyPair::generate(&mut rand::rng());
    let details = {
        let mut details = wa::ADVDeviceIdentity::default();
        details.raw_id = Some(1);
        details.timestamp = Some(0);
        details.key_index = Some(1);
        details.encode_to_vec()
    };
    let signature = account
        .private_key
        .calculate_signature(&[&[6, 0], &*details, identity].concat(), &mut rand::rng())
        .unwrap();
    let signed = {
        let mut signed = wa::ADVSignedDeviceIdentity::default();
        signed.details = Some(details);
        signed.account_signature_key = Some(account.public_key.public_key_bytes().to_vec());
        signed.account_signature = Some(signature.to_vec());
        signed.encode_to_vec()
    };
    let proof = {
        let mut proof = wa::ADVSignedDeviceIdentityHMAC::default();
        proof.hmac = Some(hmac_sha256_two_part(secret, &signed, &[]).to_vec());
        proof.details = Some(signed);
        proof.encode_to_vec()
    };
    let success = NodeBuilder::new("pair-success").children([
        NodeBuilder::new("device-identity").bytes(proof).build(),
        NodeBuilder::new("device")
            .attr("jid", DEVICE)
            .attr("lid", "100000000000001:1@lid")
            .build(),
        NodeBuilder::new("platform").attr("name", "test").build(),
    ]);
    iq("pair-success", "set")
        .children([success.build()])
        .build()
}

pub fn attribute(node: &Node, name: &str) -> Option<String> {
    let node = node.as_node_ref();
    let value = node.attrs().optional_string(name)?;
    Some(value.into_owned())
}

fn iq(id: &str, kind: &str) -> NodeBuilder {
    NodeBuilder::new("iq")
        .attr("id", id)
        .attr("from", whatsapp_rust::Jid::new("", Host::Pn))
        .attr("type", kind)
}

/// Opens connections to the server.
pub struct Dial(pub Arc<WhatsApp>);

#[async_trait]
impl TransportFactory for Dial {
    async fn create_transport(
        &self,
    ) -> std::result::Result<(Arc<dyn Transport>, Receiver<TransportEvent>), TransportError> {
        let mut state = self.0.state();
        state.connections += 1;
        if state.unreachable {
            return Err("unreachable".into());
        }
        let (sender, events) = unbounded();
        let connection = Arc::new(Connection {
            server: Arc::clone(&self.0),
            noise: Mutex::new(Noise::Hello),
            events: sender,
        });
        state.current = Some(Arc::clone(&connection));
        Ok((connection, events))
    }
}

struct Connection {
    server: Arc<WhatsApp>,
    noise: Mutex<Noise>,
    events: Sender<TransportEvent>,
}

enum Noise {
    Hello,
    Finish(Box<NoiseHandshake>, KeyPair),
    Open {
        read: NoiseCipher,
        write: NoiseCipher,
        received: u32,
        sent: u32,
    },
    Closed,
}

impl Connection {
    fn receive(&self, data: &[u8]) -> Result<()> {
        let mut rest = data.strip_prefix(&WA_CONN_HEADER).unwrap_or(data);
        while let [a, b, c, tail @ ..] = rest {
            let length = usize::from(*a) << 16 | usize::from(*b) << 8 | usize::from(*c);
            let (body, next) = tail.split_at_checked(length).ok_or("short frame")?;
            self.frame(body)?;
            rest = next;
        }
        Ok(())
    }

    fn frame(&self, body: &[u8]) -> Result<()> {
        let mut noise = self.noise.lock().unwrap();
        let (next, node) = match std::mem::replace(&mut *noise, Noise::Closed) {
            Noise::Hello => (self.hello(body)?, None),
            Noise::Finish(handshake, ephemeral) => {
                let (open, payload) = finish(*handshake, &ephemeral, body)?;
                if let Some(registration) = Registration::read(&payload) {
                    self.server.state().registration = Some(Arc::new(registration));
                }
                (open, None)
            }
            Noise::Open {
                read,
                write,
                received,
                sent,
            } => {
                let mut plain = BytesMut::from(body);
                read.decrypt_in_place_with_counter(received, &mut plain)?;
                let node = OwnedNodeRef::new(unpack(&plain)?.into_owned())?;
                let received = received + 1;
                let open = Noise::Open {
                    read,
                    write,
                    received,
                    sent,
                };
                (open, Some(node))
            }
            Noise::Closed => return Err("closed".into()),
        };
        let opened = node.is_none() && matches!(next, Noise::Open { .. });
        *noise = next;
        drop(noise);
        match node {
            Some(node) => self.answer(node.get()),
            None if opened => self.greet(),
            None => Ok(()),
        }
    }

    fn hello(&self, body: &[u8]) -> Result<Noise> {
        let hello = whatsapp_rust::waproto::codec::handshake_message_decode(body)?;
        let hello = hello.client_hello.into_option().ok_or("no hello")?;
        let peer: [u8; 32] = hello.ephemeral.ok_or("no key")?.as_slice().try_into()?;
        let identity = KeyPair::generate(&mut rand::rng());
        let ephemeral = KeyPair::generate(&mut rand::rng());
        let ephemeral_public = ephemeral.public_key.public_key_bytes();

        let mut noise = NoiseHandshake::new(NOISE_PATTERN_XX, &WA_CONN_HEADER)?;
        noise.authenticate(&peer);
        noise.authenticate(ephemeral_public);
        noise.mix_shared_secret(ephemeral.private_key.serialize(), &peer)?;
        let encrypted = noise.encrypt(identity.public_key.public_key_bytes())?;
        noise.mix_shared_secret(identity.private_key.serialize(), &peer)?;
        let certificate = certificate(identity.public_key.public_key_bytes());
        let payload = noise.encrypt(&certificate)?;

        let mut server_hello = wa::handshake_message::ServerHello::default();
        server_hello.ephemeral = Some(ephemeral_public.to_vec());
        server_hello.r#static = Some(encrypted);
        server_hello.payload = Some(payload);
        let mut answer = wa::HandshakeMessage::default();
        answer.server_hello = server_hello.into();
        self.write(&whatsapp_rust::waproto::codec::handshake_message_to_vec(
            &answer,
        ))?;
        Ok(Noise::Finish(Box::new(noise), ephemeral))
    }

    fn greet(&self) -> Result<()> {
        let state = self.server.state();
        if let Some(refusal) = &state.refusal {
            return self.reply(refusal.clone());
        }
        if state.paired {
            self.reply(
                NodeBuilder::new("success")
                    .attr("lid", "100000000000001:1@lid")
                    .build(),
            )?;
            for waiting in &state.waiting {
                self.reply(waiting.node.clone())?;
            }
            if state.stalled {
                return Ok(());
            }
            let offline = NodeBuilder::new("offline").attr("count", "0").build();
            return self.reply(NodeBuilder::new("ib").children([offline]).build());
        }
        let refs = state.refs.iter().map(|part| {
            NodeBuilder::new("ref")
                .bytes(part.as_bytes().to_vec())
                .build()
        });
        let device = NodeBuilder::new("pair-device").children(refs).build();
        self.reply(iq("pair-device", "set").children([device]).build())
    }

    fn answer(&self, node: &NodeRef<'_>) -> Result<()> {
        let mut state = self.server.state();
        state.received.push(node.to_owned());
        if matches!(node.tag.as_ref(), "receipt" | "ack") {
            let id = node.attrs().optional_string("id");
            let waits = |waiting: &Waiting| waiting.id.as_deref() != id.as_deref();
            state.waiting.retain(waits);
            return Ok(());
        }
        if node.tag == "message" {
            let id = node.attrs().optional_string("id").ok_or("no id")?;
            let to = node.attrs().optional_jid("to").ok_or("no address")?;
            let accepted = NodeBuilder::new("ack")
                .attr("class", "message")
                .attr("id", &*id)
                .attr("from", to)
                .attr("t", "1700000000");
            return self.reply(accepted.build());
        }
        if node.tag != "iq" {
            return Ok(());
        }
        let id = node.attrs().optional_string("id").ok_or("no id")?;
        if node.get_optional_child("pair-device-sign").is_some() {
            state.paired = true;
            return self.reply(NodeBuilder::new("stream:error").attr("code", "515").build());
        }
        let kind = node.attrs().optional_string("type").ok_or("no type")?;
        if kind == "result" {
            return Ok(());
        }
        let mut answer = iq(&id, "result");
        if node.get_optional_child("remove-companion-device").is_some() {
            match state.sign_out {
                SignOut::Accept => {}
                SignOut::Refuse => answer = refusal(&id),
                SignOut::Ignore => return Ok(()),
            }
        } else if node.get_optional_child("link_code_companion_reg").is_some() {
            let part = NodeBuilder::new("link_code_pairing_ref")
                .bytes(b"synthetic".to_vec())
                .build();
            let registration = NodeBuilder::new("link_code_companion_reg").children([part]);
            answer = answer.children([registration.build()]);
        } else if let Some(content) = state.look_up(node) {
            answer = answer.children([content]);
        } else if node.get_optional_child("active").is_none() {
            answer = refusal(&id);
        }
        self.reply(answer.build())
    }

    fn reply(&self, node: Node) -> Result<()> {
        let mut noise = self.noise.lock().unwrap();
        let Noise::Open { write, sent, .. } = &mut *noise else {
            return Err("not open".into());
        };
        let encrypted = write.encrypt_with_counter(*sent, &marshal(&node)?)?;
        *sent += 1;
        self.write(&encrypted)
    }

    fn write(&self, body: &[u8]) -> Result<()> {
        let frame = encode_frame(body, None)?;
        self.events
            .try_send(TransportEvent::DataReceived(frame.into()))?;
        Ok(())
    }
}

impl State {
    fn look_up(&self, question: &NodeRef<'_>) -> Option<Node> {
        let child = |name| question.get_optional_child(name);
        let nodes =
            |tag: &'static str, nodes: Vec<Node>| NodeBuilder::new(tag).children(nodes).build();
        if let Some(query) = child("usync") {
            let asked = users(query.get_optional_child("list")?);
            let devices = |jid: Jid| {
                self.find(&jid)?;
                let device = NodeBuilder::new("device").attr("id", "0").build();
                let devices = nodes("devices", vec![nodes("device-list", vec![device])]);
                let user = NodeBuilder::new("user")
                    .attr("jid", jid)
                    .children([devices]);
                Some(user.build())
            };
            let found = asked.into_iter().filter_map(devices).collect();
            return Some(nodes("usync", vec![nodes("list", found)]));
        }
        if let Some(keys) = child("key") {
            let bundle = |jid: Jid| Some(self.find(&jid)?.bundle.clone());
            return Some(nodes(
                "list",
                users(keys).into_iter().filter_map(bundle).collect(),
            ));
        }
        if child("participating").is_some() {
            return Some(nodes("groups", self.groups.clone()));
        }
        match question.attrs().optional_string("xmlns")?.as_ref() {
            "w:g2" => Some(nodes("groups", self.groups.clone())),
            "w:mex" => {
                let answer = serde_json::json!({
                    "data": { "xwa2_newsletter_subscribed": self.channels }
                });
                let answer = answer.to_string().into_bytes();
                Some(NodeBuilder::new("result").bytes(answer).build())
            }
            "w:m" => {
                let host = NodeBuilder::new("host")
                    .attr("hostname", "media.invalid")
                    .attr("type", "primary");
                let hosts = NodeBuilder::new("media_conn")
                    .attr("auth", "synthetic")
                    .attr("ttl", "3600")
                    .children([host.build()]);
                Some(hosts.build())
            }
            "newsletter" => Some(nodes("messages", self.posts.clone())),
            _ => None,
        }
    }

    fn find(&self, jid: &Jid) -> Option<&Arc<Person>> {
        self.people.iter().find(|person| person.jid == *jid)
    }
}

fn users(list: &NodeRef<'_>) -> Vec<Jid> {
    let users = list.children().unwrap_or_default().iter();
    users
        .filter_map(|user| user.attrs().optional_jid("jid"))
        .collect()
}

fn refusal(id: &str) -> NodeBuilder {
    let error = NodeBuilder::new("error")
        .attr("code", "503")
        .attr("text", "refused")
        .build();
    iq(id, "error").children([error])
}

fn finish(mut noise: NoiseHandshake, ephemeral: &KeyPair, body: &[u8]) -> Result<(Noise, Vec<u8>)> {
    let finish = whatsapp_rust::waproto::codec::handshake_message_decode(body)?;
    let finish = finish.client_finish.into_option().ok_or("no finish")?;
    let peer = noise.decrypt(&finish.r#static.ok_or("no key")?)?;
    let peer: [u8; 32] = peer.as_slice().try_into()?;
    noise.mix_shared_secret(ephemeral.private_key.serialize(), &peer)?;
    let payload = noise.decrypt(&finish.payload.ok_or("no payload")?)?;
    let (read, write) = noise.finish()?;
    let open = Noise::Open {
        read,
        write,
        received: 0,
        sent: 0,
    };
    Ok((open, payload))
}

/// The certificate of the server. Its signatures are empty, so the tests turn that check off.
fn certificate(key: &[u8]) -> Vec<u8> {
    let signed = |serial, issuer, key: &[u8]| {
        let mut details = wa::cert_chain::noise_certificate::Details::default();
        details.serial = Some(serial);
        details.issuer_serial = Some(issuer);
        details.key = Some(key.to_vec());
        details.not_before = Some(1_700_000_000);
        details.not_after = Some(1_900_000_000);
        let mut certificate = wa::cert_chain::NoiseCertificate::default();
        certificate.details = Some(details.encode_to_vec());
        certificate.signature = Some(vec![0; 64]);
        certificate
    };
    let mut chain = wa::CertChain::default();
    chain.leaf = signed(2, 1, key).into();
    chain.intermediate = signed(1, 0, &[0xCC; 32]).into();
    chain.encode_to_vec()
}

#[async_trait]
impl Transport for Connection {
    async fn send(&self, data: Bytes) -> std::result::Result<(), TransportError> {
        self.receive(&data)
    }

    async fn disconnect(&self) {
        self.events.close();
    }
}

/// The files of WhatsApp. It takes every file, and gives back what a test puts in `served`.
#[derive(Default)]
pub struct Uploads {
    pub files: Mutex<Vec<Bytes>>,
    /// The answer to every download: a status and the bytes.
    pub served: Mutex<Option<(u16, Bytes)>>,
    /// The addresses of the downloads.
    pub asked: Mutex<Vec<String>>,
    running: AtomicUsize,
    /// The most uploads that ran at the same time.
    pub most: AtomicUsize,
}

#[async_trait]
impl HttpClient for Uploads {
    async fn execute(&self, request: HttpRequest) -> std::result::Result<HttpResponse, HttpError> {
        assert!(request.url.starts_with("https://media.invalid/"));
        let running = self.running.fetch_add(1, Ordering::SeqCst) + 1;
        self.most.fetch_max(running, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(200)).await;
        self.running.fetch_sub(1, Ordering::SeqCst);
        self.files.lock().unwrap().extend(request.body);
        let place = br#"{"url":"https://media.invalid/file","direct_path":"/file"}"#;
        Ok(HttpResponse::new(200, place.to_vec()))
    }

    fn supports_streaming(&self) -> bool {
        true
    }

    fn execute_streaming(
        &self,
        request: HttpRequest,
    ) -> std::result::Result<StreamingHttpResponse, HttpError> {
        self.asked.lock().unwrap().push(request.url);
        let served = self.served.lock().unwrap().clone();
        let (status, bytes) = served.ok_or(HttpError::StreamingUnsupported)?;
        let body = Cursor::new(bytes);
        Ok(StreamingHttpResponse::new(status, Box::new(body)))
    }
}

pub struct NoHttp;

#[async_trait]
impl HttpClient for NoHttp {
    async fn execute(&self, _: HttpRequest) -> std::result::Result<HttpResponse, HttpError> {
        Err(HttpError::StreamingUnsupported)
    }
}

//! A small WhatsApp server in this process. It speaks the encrypted protocol, but it has no network
//! and only synthetic data.

use std::error::Error;
use std::sync::{Arc, Mutex, MutexGuard};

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
use whatsapp_rust::wacore_binary::consts::{NOISE_PATTERN_XX, WA_CONN_HEADER};
use whatsapp_rust::wacore_binary::{Node, NodeRef, marshal, util::unpack};
use whatsapp_rust::waproto::whatsapp as wa;
use whatsapp_rust::{NodeBuilder, OwnedNodeRef, Server as Host};

type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;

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
    waiting: Vec<Node>,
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
        self.state().waiting.push(node);
    }

    pub fn received(&self) -> Vec<Node> {
        self.state().received.clone()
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
            .attr("jid", "10000000000:1@s.whatsapp.net")
            .attr("lid", "100000000000001:1@lid")
            .build(),
        NodeBuilder::new("platform").attr("name", "test").build(),
    ]);
    iq("pair-success", "set")
        .children([success.build()])
        .build()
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
            Noise::Finish(handshake, ephemeral) => (finish(*handshake, &ephemeral, body)?, None),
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
            for node in &state.waiting {
                self.reply(node.clone())?;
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

fn refusal(id: &str) -> NodeBuilder {
    let error = NodeBuilder::new("error")
        .attr("code", "503")
        .attr("text", "refused")
        .build();
    iq(id, "error").children([error])
}

fn finish(mut noise: NoiseHandshake, ephemeral: &KeyPair, body: &[u8]) -> Result<Noise> {
    let finish = whatsapp_rust::waproto::codec::handshake_message_decode(body)?;
    let finish = finish.client_finish.into_option().ok_or("no finish")?;
    let peer = noise.decrypt(&finish.r#static.ok_or("no key")?)?;
    let peer: [u8; 32] = peer.as_slice().try_into()?;
    noise.mix_shared_secret(ephemeral.private_key.serialize(), &peer)?;
    noise.decrypt(&finish.payload.ok_or("no payload")?)?;
    let (read, write) = noise.finish()?;
    Ok(Noise::Open {
        read,
        write,
        received: 0,
        sent: 0,
    })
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

pub struct NoHttp;

#[async_trait]
impl HttpClient for NoHttp {
    async fn execute(&self, _: HttpRequest) -> std::result::Result<HttpResponse, HttpError> {
        Err(HttpError::StreamingUnsupported)
    }
}

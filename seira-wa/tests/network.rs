//! The network code against TLS servers on this computer.

use std::io::{self, Read, Write};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use rcgen::{BasicConstraints, CertificateParams, CertifiedIssuer, IsCa, KeyPair};
use rustls::ServerConfig;
use rustls::crypto::{CryptoProvider, ring};
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use seira_wa::engine::Engine;
use seira_wa::network::{Https, NetworkError, Trust, WebSocket};
use seira_wa::unavailable::UnavailableBackend;
use serde_json::json;
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
use tokio_rustls::TlsAcceptor;
use tokio_rustls::server::TlsStream;
use tokio_websockets::{CloseCode, Message, ServerBuilder};
use whatsapp_rust::bytes::Bytes;
use whatsapp_rust::http::{HttpClient, HttpRequest};
use whatsapp_rust::transport::{TransportEvent, TransportFactory};
use whatsapp_rust::wacore::net::DisconnectReason;

#[expect(deprecated, reason = "the same provider as in the client")]
fn provider() -> Arc<CryptoProvider> {
    Arc::new(ring::default_provider())
}

struct Server {
    port: u16,
    authority: CertificateDer<'static>,
    /// How many clients accepted the certificate.
    accepted: Arc<AtomicUsize>,
}

impl Server {
    /// Starts a server with a new authority and a certificate for `host`.
    async fn start<F>(host: &str, answer: fn(TlsStream<TcpStream>) -> F) -> Self
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let mut params = CertificateParams::new([]).unwrap();
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        let authority = CertifiedIssuer::self_signed(params, KeyPair::generate().unwrap()).unwrap();
        let key = KeyPair::generate().unwrap();
        let certificate = CertificateParams::new([host.to_owned()])
            .unwrap()
            .signed_by(&key, &authority)
            .unwrap();
        let config = ServerConfig::builder_with_provider(provider())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![certificate.der().clone()],
                PrivateKeyDer::Pkcs8(key.serialize_der().into()),
            )
            .unwrap();
        let acceptor = TlsAcceptor::from(Arc::new(config));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let server = Self {
            port: listener.local_addr().unwrap().port(),
            authority: authority.der().clone(),
            accepted: Arc::default(),
        };
        let accepted = Arc::clone(&server.accepted);
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                // The handshake ends well only when the client accepts the certificate.
                if let Ok(stream) = acceptor.accept(stream).await {
                    accepted.fetch_add(1, Ordering::SeqCst);
                    tokio::spawn(answer(stream));
                }
            }
        });
        server
    }

    fn trust(&self) -> Trust {
        Trust::only(vec![self.authority.clone()]).unwrap()
    }

    fn socket(&self, trust: &Trust) -> WebSocket {
        WebSocket::new(&format!("wss://localhost:{}/ws/chat", self.port), trust).unwrap()
    }

    fn url(&self, path: &str) -> String {
        format!("https://localhost:{}{path}", self.port)
    }
}

/// Echoes each message, closes with a private text after `bye`, and sends too much after `more`. Only the right `Origin` gets in.
async fn chat(stream: TlsStream<TcpStream>) {
    let (request, mut socket) = ServerBuilder::new().accept(stream).await.unwrap();
    if request.headers()["origin"] != "https://web.whatsapp.com" || request.uri() != "/ws/chat" {
        return;
    }
    while let Some(Ok(message)) = socket.next().await {
        if message.is_close() {
            return;
        }
        let answer = match message.as_payload().as_ref() {
            b"bye" => Message::close(Some(CloseCode::GOING_AWAY), "synthetic private text"),
            b"more" => Message::binary(vec![0; (20 << 20) + 1]),
            _ => message,
        };
        if socket.send(answer).await.is_err() {
            return;
        }
    }
}

/// Accepts the socket and then never reads.
async fn mute(stream: TlsStream<TcpStream>) {
    let _open = ServerBuilder::new().accept(stream).await.unwrap();
    std::future::pending().await
}

async fn pages(mut stream: TlsStream<TcpStream>) {
    let mut request = Vec::new();
    while !request.ends_with(b"\r\n\r\n") && !request.ends_with(b"synthetic body") {
        request.push(stream.read_u8().await.unwrap());
        if request.ends_with(b"\r\n\r\n") && request.starts_with(b"POST") {
            let mut body = [0; 14];
            stream.read_exact(&mut body).await.unwrap();
            request.extend(body);
        }
    }
    let request = String::from_utf8(request).unwrap();
    let (status, header, body) = match request.split(' ').nth(1).unwrap() {
        "/moved" => ("302 Found", "location: /target\r\n", String::new()),
        "/echo" => ("200 OK", "", request),
        "/broken" => ("503 Unavailable", "", "try later".to_owned()),
        "/large" => ("200 OK", "", "a".repeat((10 << 20) + 1)),
        "/file" => ("200 OK", "", "a".repeat((10 << 20) + 1)),
        "/large-file" => ("200 OK", "", "a".repeat((20 << 20) + 1)),
        "/large-error" => ("503 Unavailable", "", "a".repeat((10 << 20) + 1)),
        "/target" => ("200 OK", "", "target".to_owned()),
        _ => panic!("an unknown page"),
    };
    let length = body.len();
    let answer = format!(
        "HTTP/1.1 {status}\r\n{header}content-length: {length}\r\nconnection: close\r\n\r\n{body}"
    );
    let _ = stream.write_all(answer.as_bytes()).await;
    let _ = stream.shutdown().await;
}

fn system() -> Trust {
    Trust::system().expect("this computer has trusted certificates")
}

#[tokio::test]
async fn a_certificate_that_the_system_does_not_trust_is_refused() {
    let server = Server::start("localhost", chat).await;
    let refused = server.socket(&system()).create_transport().await;
    assert_eq!(server.accepted.load(Ordering::SeqCst), 0);
    // The text must not hold the address.
    assert_eq!(refused.err().unwrap().to_string(), "cannot connect");
    assert!(
        server
            .socket(&server.trust())
            .create_transport()
            .await
            .is_ok()
    );

    let server = Server::start("localhost", pages).await;
    let get = || HttpRequest::get(server.url("/target"));
    let refused = Https::new(&system()).execute(get()).await;
    assert_eq!(refused.err().unwrap().to_string(), "the request failed");
    let answer = Https::new(&server.trust()).execute(get()).await.unwrap();
    assert_eq!(answer.body, b"target");
}

#[tokio::test]
async fn a_trusted_certificate_for_another_host_is_refused() {
    let server = Server::start("other.test", chat).await;
    let trust = server.trust();
    assert!(server.socket(&trust).create_transport().await.is_err());
    let request = HttpRequest::get(server.url("/target"));
    assert!(Https::new(&trust).execute(request).await.is_err());
}

#[tokio::test]
async fn nothing_goes_out_without_tls() {
    let trust = system();
    let socket = WebSocket::new("ws://localhost/ws/chat", &trust);
    assert_eq!(socket.err(), Some(NetworkError::Connect));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let request = HttpRequest::get(format!("http://localhost:{port}/"));
    assert!(Https::new(&trust).execute(request).await.is_err());
    let connection = timeout(Duration::from_millis(100), listener.accept()).await;
    assert!(connection.is_err());
}

#[test]
fn a_list_without_a_readable_certificate_is_refused() {
    for list in [
        vec![],
        vec![CertificateDer::from(b"no certificate".to_vec())],
    ] {
        assert_eq!(Trust::only(list).err(), Some(NetworkError::NoCertificates));
    }
}

#[tokio::test]
async fn a_socket_carries_messages_until_the_server_closes_it() {
    let server = Server::start("localhost", chat).await;
    let socket = server.socket(&server.trust());
    let (transport, events) = socket.create_transport().await.unwrap();
    assert!(matches!(events.recv().await, Ok(TransportEvent::Connected)));
    for data in [Bytes::from_static(b"one"), Bytes::from(vec![7; 100_000])] {
        transport.send(data.clone()).await.unwrap();
        let Ok(TransportEvent::DataReceived(echo)) = events.recv().await else {
            panic!("no message");
        };
        assert_eq!(echo, data);
    }
    transport.send(Bytes::from_static(b"bye")).await.unwrap();
    let Ok(TransportEvent::Disconnected(reason)) = events.recv().await else {
        panic!("still open");
    };
    // The text of the server stays out of the reason, which the client can log.
    let want = DisconnectReason::ServerClose {
        code: Some(1001),
        reason: String::new(),
    };
    assert_eq!(reason, want);
    assert!(events.recv().await.is_err());
}

#[tokio::test]
async fn a_disconnect_ends_the_socket() {
    let server = Server::start("localhost", chat).await;
    let socket = server.socket(&server.trust());
    let (transport, events) = socket.create_transport().await.unwrap();
    transport.disconnect().await;
    transport.disconnect().await;
    let sent = transport.send(Bytes::from_static(b"late")).await;
    assert_eq!(sent.unwrap_err().to_string(), "the connection is closed");
    assert!(matches!(events.recv().await, Ok(TransportEvent::Connected)));
    assert!(matches!(
        events.recv().await,
        Ok(TransportEvent::Disconnected(_))
    ));
    assert!(events.recv().await.is_err());

    // A client that only drops the transport must not leave the connection open.
    let (transport, events) = socket.create_transport().await.unwrap();
    drop(transport);
    let end = async { while events.recv().await.is_ok() {} };
    timeout(Duration::from_secs(5), end).await.unwrap();
}

#[tokio::test]
async fn a_message_that_is_too_large_ends_the_socket() {
    let server = Server::start("localhost", chat).await;
    let socket = server.socket(&server.trust());
    let (transport, events) = socket.create_transport().await.unwrap();
    assert!(matches!(events.recv().await, Ok(TransportEvent::Connected)));
    transport.send(Bytes::from_static(b"more")).await.unwrap();
    let end = events.recv().await;
    let Ok(TransportEvent::Disconnected(DisconnectReason::ReadError(text))) = end else {
        panic!("the message was read");
    };
    assert_eq!(text, "cannot read");
}

#[tokio::test]
async fn a_disconnect_ends_a_send_that_nobody_reads() {
    let server = Server::start("localhost", mute).await;
    let socket = server.socket(&server.trust());
    let (transport, _events) = socket.create_transport().await.unwrap();
    let sender = Arc::clone(&transport);
    let send = tokio::spawn(async move { sender.send(Bytes::from(vec![0; 40 << 20])).await });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!send.is_finished());
    transport.disconnect().await;
    let sent = timeout(Duration::from_secs(1), send).await.unwrap();
    assert!(sent.unwrap().is_err());
}

#[tokio::test]
async fn an_answer_that_is_too_large_is_refused() {
    let server = Server::start("localhost", pages).await;
    let http = Https::new(&server.trust());
    let large = http.execute(HttpRequest::get(server.url("/large"))).await;
    assert!(large.is_err());
    let error = http
        .execute(HttpRequest::get(server.url("/large-error")))
        .await;
    let error = error.unwrap();
    assert_eq!((error.status_code, error.body.len()), (503, 0));
}

#[tokio::test]
async fn a_file_is_read_as_it_comes() {
    let server = Server::start("localhost", pages).await;
    let trusted = server.trust();
    // The status, how many bytes came, and if they ended without an error.
    let read = async |trust: &Trust, request: HttpRequest| {
        let http = Https::new(trust);
        assert!(http.supports_streaming());
        let read = tokio::task::spawn_blocking(move || {
            let mut answer = http.execute_streaming(request).map_err(|e| e.to_string())?;
            let end = answer.body.read_to_end(&mut Vec::new());
            Ok::<_, String>((answer.status_code, end.map_err(|error| error.to_string())))
        });
        read.await.unwrap()
    };
    let get = |path: &str| HttpRequest::get(server.url(path));

    let file = read(&trusted, get("/file")).await;
    assert_eq!(file, Ok((200, Ok((10 << 20) + 1))));
    // A redirect is not followed.
    assert_eq!(read(&trusted, get("/moved")).await, Ok((302, Ok(0))));
    let accepted = server.accepted.load(Ordering::SeqCst);
    assert_eq!(accepted, 2);

    let (status, end) = read(&trusted, get("/large-file")).await.unwrap();
    assert_eq!(status, 200);
    // The error of the library stays out, because it can hold the address.
    let hidden = io::Error::from(io::ErrorKind::Other).to_string();
    assert_eq!(end, Err(hidden));

    let refused = Err("the request failed".to_owned());
    assert_eq!(read(&system(), get("/file")).await, refused);
    let open = HttpRequest::get(format!("http://localhost:{}/file", server.port));
    assert_eq!(read(&trusted, open).await, refused);
    let post = HttpRequest::post(server.url("/echo"));
    assert_eq!(read(&trusted, post).await, refused);
}

#[tokio::test]
async fn a_request_gets_the_answer_as_it_is() {
    let server = Server::start("localhost", pages).await;
    let http = Https::new(&server.trust());

    let moved = http.execute(HttpRequest::get(server.url("/moved"))).await;
    assert_eq!(moved.unwrap().status_code, 302);
    assert_eq!(server.accepted.load(Ordering::SeqCst), 1);

    let broken = http.execute(HttpRequest::get(server.url("/broken"))).await;
    let broken = broken.unwrap();
    assert_eq!(
        (broken.status_code, &*broken.body),
        (503, &b"try later"[..])
    );

    let post = HttpRequest::post(server.url("/echo"))
        .with_header("x-synthetic", "yes")
        .with_body(&b"synthetic body"[..]);
    let echo = http.execute(post).await.unwrap().body_string().unwrap();
    assert!(echo.contains("x-synthetic: yes\r\n"), "{echo}");
    assert!(echo.contains("content-length: 14\r\n"), "{echo}");
    assert!(echo.ends_with("\r\n\r\nsynthetic body"), "{echo}");
}

#[test]
fn the_binary_opens_its_store_only_with_a_data_folder() {
    let parent = TempDir::new().unwrap();
    let folder = parent.path().join("wa");
    let run = |data: Option<&std::path::Path>| {
        let mut command = Command::new(env!("CARGO_BIN_EXE_seira-wa"));
        command.env_remove("SEIRA_WA_DATA_DIR").stdin(Stdio::null());
        if let Some(data) = data {
            command.env("SEIRA_WA_DATA_DIR", data);
        }
        let output = command.output().unwrap();
        let text = |bytes| String::from_utf8(bytes).unwrap();
        (
            output.status.code(),
            text(output.stdout),
            text(output.stderr),
        )
    };
    let hello = "{\"type\":\"hello\",\"version\":1}\n".to_owned();
    assert_eq!(run(None), (Some(0), hello.clone(), String::new()));
    assert!(!folder.exists());
    assert_eq!(run(Some(&folder)), (Some(0), hello, String::new()));
    assert!(folder.join("session.db").is_file());

    // A file is in the place of the folder.
    let file = folder.join("session.db");
    let error = "seira-wa: cannot open the session store\n".to_owned();
    assert_eq!(run(Some(&file)), (Some(1), String::new(), error));
}

#[test]
fn connections_go_on_while_the_server_does_not_read() {
    const BLOCKED: Duration = Duration::from_secs(5);
    /// Takes `hello`, then blocks until the test lets it go, or for 5 seconds.
    struct Pipe(mpsc::Receiver<()>, usize);
    impl Write for Pipe {
        fn write(&mut self, data: &[u8]) -> io::Result<usize> {
            if self.1 > 0 {
                let _ = self.0.recv_timeout(BLOCKED);
            }
            self.1 += 1;
            Ok(data.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let (free, blocked) = mpsc::channel();
    runtime.block_on(async {
        let engine = Engine::start(Arc::new(UnavailableBackend), Pipe(blocked, 0)).unwrap();
        let start = Instant::now();
        let stuck = tokio::spawn(async move {
            let _ = engine.deliver("n1", "e1", &json!({})).await;
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        tokio::spawn(async {}).await.unwrap();
        assert!(start.elapsed() < BLOCKED / 2);
        assert!(!stuck.is_finished());
        drop(free);
        stuck.abort();
    });
}

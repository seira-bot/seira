//! The connections to WhatsApp: a WebSocket for the chat protocol and HTTPS for single requests.
//!
//! Both trust only the certificates that the operating system trusts. No error holds an address, a
//! certificate or a part of an answer.

use std::error::Error;
use std::fmt;
use std::io::{self, Read};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use rustls::crypto::{CryptoProvider, ring};
use rustls::pki_types::CertificateDer;
use rustls::{ClientConfig, RootCertStore};
use tokio::net::{TcpStream, lookup_host};
use tokio::sync::Mutex;
use tokio::time::timeout;
use tokio_rustls::TlsConnector;
use tokio_util::sync::{CancellationToken, DropGuard};
use tokio_websockets::{
    ClientBuilder, CloseCode, Connector, Limits, MaybeTlsStream, Message, WebSocketStream,
};
use ureq::http::{HeaderValue, Uri, header::ORIGIN};
use ureq::tls::{Certificate, RootCerts, TlsConfig, TlsProvider};
use whatsapp_rust::async_channel::{Receiver, Sender, bounded};
use whatsapp_rust::async_trait;
use whatsapp_rust::bytes::Bytes;
use whatsapp_rust::http::{HttpClient, HttpError, HttpRequest, HttpResponse};
use whatsapp_rust::transport::{Transport, TransportError, TransportEvent, TransportFactory};
use whatsapp_rust::wacore::net::{
    DisconnectReason, RacingTransportFactory, StreamingHttpResponse, WHATSAPP_WEB_ORIGIN,
    WHATSAPP_WEB_WS_URL, WHATSAPP_WEB_WS_URL_FALLBACK,
};
use whatsapp_rust::{ClientOptions, TokioRuntime};

use crate::client::Network;

/// The limits of one request. The client gives up on its version request after 20 seconds.
const HTTP_CONNECT: Duration = Duration::from_secs(10);
const HTTP_TOTAL: Duration = Duration::from_secs(20);
/// How long one address of a chat endpoint may take to answer, before the next one gets its turn.
const ADDRESS: Duration = Duration::from_secs(5);
/// The largest answer to a request that is not for a file.
const MAX_ANSWER_BYTES: u64 = 10 << 20;
/// The limits of one try to download a file.
const FILE_TOTAL: Duration = Duration::from_secs(90);
const MAX_FILE_BYTES: u64 = 20 << 20;
/// The largest message from WhatsApp. One frame of the protocol has less than 16 MiB, and a message can
/// hold a few of them.
const MAX_MESSAGE_BYTES: usize = 20 << 20;
/// How long a close may wait for a peer that does not read.
const CLOSE: Duration = Duration::from_secs(2);
/// How many received messages may wait for the client.
const EVENTS: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NetworkError {
    /// The operating system has no list of trusted certificates.
    NoCertificates,
    /// The server is not reachable, or its certificate is not trusted.
    Connect,
    Closed,
    Request,
}

impl fmt::Display for NetworkError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::NoCertificates => "the system has no trusted certificates",
            Self::Connect => "cannot connect",
            Self::Closed => "the connection is closed",
            Self::Request => "the request failed",
        })
    }
}

impl Error for NetworkError {}

/// The certificate authorities that may vouch for a server.
#[derive(Clone)]
pub struct Trust(Vec<CertificateDer<'static>>);

impl Trust {
    /// Reads the authorities that the operating system trusts now.
    pub fn system() -> Result<Self, NetworkError> {
        Self::only(rustls_native_certs::load_native_certs().certs)
    }

    pub fn only(authorities: Vec<CertificateDer<'static>>) -> Result<Self, NetworkError> {
        // A system list can hold an old certificate that the TLS library cannot read.
        let readable = |authority: &CertificateDer<'static>| {
            RootCertStore::empty().add(authority.clone()).is_ok()
        };
        let authorities: Vec<_> = authorities.into_iter().filter(readable).collect();
        if authorities.is_empty() {
            return Err(NetworkError::NoCertificates);
        }
        Ok(Self(authorities))
    }

    fn tls(&self) -> Result<TlsConnector, NetworkError> {
        let mut roots = RootCertStore::empty();
        roots.add_parsable_certificates(self.0.iter().cloned());
        let config = ClientConfig::builder_with_provider(provider())
            .with_safe_default_protocol_versions()
            .map_err(|_| NetworkError::Connect)?
            .with_root_certificates(roots)
            .with_no_client_auth();
        Ok(TlsConnector::from(Arc::new(config)))
    }
}

#[expect(
    deprecated,
    reason = "the other provider adds a C library, and the client has no need of it"
)]
fn provider() -> Arc<CryptoProvider> {
    Arc::new(ring::default_provider())
}

/// The network of WhatsApp. It tries both chat endpoints and keeps the first that answers.
pub fn whatsapp(trust: &Trust) -> Result<Network, NetworkError> {
    let tls = trust.tls()?;
    Ok(Network {
        transport: Arc::new(RacingTransportFactory::new(
            Arc::new(WebSocket::with_tls(WHATSAPP_WEB_WS_URL, tls.clone())?),
            Arc::new(WebSocket::with_tls(WHATSAPP_WEB_WS_URL_FALLBACK, tls)?),
            Arc::new(TokioRuntime),
        )),
        http: Arc::new(Https::new(trust)),
        options: ClientOptions::default(),
    })
}

/// Opens encrypted WebSockets to one endpoint.
pub struct WebSocket {
    url: Uri,
    tls: Connector,
}

impl WebSocket {
    /// Refuses a URL without TLS.
    pub fn new(url: &str, trust: &Trust) -> Result<Self, NetworkError> {
        Self::with_tls(url, trust.tls()?)
    }

    fn with_tls(url: &str, tls: TlsConnector) -> Result<Self, NetworkError> {
        let url: Uri = url.parse().map_err(|_| NetworkError::Connect)?;
        if url.scheme_str() != Some("wss") {
            return Err(NetworkError::Connect);
        }
        Ok(Self {
            url,
            tls: Connector::Rustls(tls),
        })
    }

    async fn connect(&self) -> Result<Stream, NetworkError> {
        // The URL has brackets around an IPv6 address, and an address has none.
        let host = self.url.host().ok_or(NetworkError::Connect)?;
        let host = host.trim_start_matches('[').trim_end_matches(']');
        let port = self.url.port_u16().unwrap_or(443);
        let addresses = lookup_host((host, port))
            .await
            .map_err(|_| NetworkError::Connect)?;
        let stream = self
            .tls
            .wrap(host, reach(addresses).await?)
            .await
            .map_err(|_| NetworkError::Connect)?;
        let (stream, _) = ClientBuilder::from_uri(self.url.clone())
            .limits(Limits::default().max_payload_len(Some(MAX_MESSAGE_BYTES)))
            .add_header(ORIGIN, HeaderValue::from_static(WHATSAPP_WEB_ORIGIN))
            .map_err(|_| NetworkError::Connect)?
            .connect_on(stream)
            .await
            .map_err(|_| NetworkError::Connect)?;
        Ok(stream)
    }
}

#[async_trait]
impl TransportFactory for WebSocket {
    async fn create_transport(
        &self,
    ) -> Result<(Arc<dyn Transport>, Receiver<TransportEvent>), TransportError> {
        let (output, input) = self.connect().await?.split();
        let (events, receiver) = bounded(EVENTS);
        let stop = CancellationToken::new();
        let _ = events.try_send(TransportEvent::Connected);
        tokio::spawn(receive(input, events, stop.clone()));
        let open = Open {
            output: Mutex::new(Some(output)),
            stop: stop.drop_guard(),
        };
        Ok((Arc::new(open), receiver))
    }
}

/// Connects to the first address that answers. The WebSocket library tries only one, and a computer can
/// have an IPv6 address for a name and no way to reach it.
async fn reach(addresses: impl Iterator<Item = SocketAddr>) -> Result<TcpStream, NetworkError> {
    for address in addresses {
        if let Ok(Ok(stream)) = timeout(ADDRESS, TcpStream::connect(address)).await {
            return Ok(stream);
        }
    }
    Err(NetworkError::Connect)
}

type Stream = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// One open WebSocket. It closes when this is dropped.
struct Open {
    output: Mutex<Option<SplitSink<Stream, Message>>>,
    stop: DropGuard,
}

#[async_trait]
impl Transport for Open {
    async fn send(&self, data: Bytes) -> Result<(), TransportError> {
        // A peer that does not read blocks this, so a disconnect ends it.
        let sent = self.stop.token().run_until_cancelled(async {
            let mut output = self.output.lock().await;
            output.as_mut()?.send(Message::binary(data)).await.ok()
        });
        Ok(sent.await.flatten().ok_or(NetworkError::Closed)?)
    }

    async fn disconnect(&self) {
        self.stop.token().cancel();
        let close = async {
            if let Some(mut output) = self.output.lock().await.take() {
                let code = Some(CloseCode::NORMAL_CLOSURE);
                let _ = output.send(Message::close(code, "")).await;
            }
        };
        let _ = timeout(CLOSE, close).await;
    }
}

/// Passes the received messages to the client until the connection ends.
async fn receive(
    mut input: SplitStream<Stream>,
    events: Sender<TransportEvent>,
    stop: CancellationToken,
) {
    let end = stop.run_until_cancelled(async {
        while let Some(message) = input.next().await {
            let Ok(message) = message else {
                return DisconnectReason::ReadError("cannot read".to_owned());
            };
            if let Some((code, _)) = message.as_close() {
                return DisconnectReason::ServerClose {
                    code: Some(code.into()),
                    reason: String::new(),
                };
            }
            if message.is_binary() {
                let data = Bytes::from(message.into_payload());
                if events
                    .send(TransportEvent::DataReceived(data))
                    .await
                    .is_err()
                {
                    return DisconnectReason::Unknown;
                }
            }
        }
        DisconnectReason::StreamEnded
    });
    let end = end.await.unwrap_or(DisconnectReason::Unknown);
    let _ = timeout(CLOSE, events.send(TransportEvent::Disconnected(end))).await;
}

/// Sends single HTTPS requests. It follows no redirect: the client checks each host itself.
pub struct Https(ureq::Agent);

impl Https {
    pub fn new(trust: &Trust) -> Self {
        let roots = trust.0.iter();
        let roots: Vec<_> = roots
            .map(|der| Certificate::from_der(der).to_owned())
            .collect();
        let tls = TlsConfig::builder()
            .provider(TlsProvider::Rustls)
            .root_certs(RootCerts::new_with_certs(&roots))
            .unversioned_rustls_crypto_provider(provider())
            .build();
        let config = ureq::Agent::config_builder()
            .tls_config(tls)
            .https_only(true)
            // The WebSocket does not use a proxy either.
            .proxy(None)
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_connect(Some(HTTP_CONNECT))
            .timeout_global(Some(HTTP_TOTAL))
            .build();
        Self(config.into())
    }
}

#[async_trait]
impl HttpClient for Https {
    async fn execute(&self, request: HttpRequest) -> Result<HttpResponse, HttpError> {
        let agent = self.0.clone();
        tokio::task::spawn_blocking(move || send(&agent, &request))
            .await
            .map_err(|_| HttpError::adapter(NetworkError::Request))?
    }

    fn supports_streaming(&self) -> bool {
        true
    }

    /// The client calls this only for the files of messages and of the history, each with a GET.
    fn execute_streaming(&self, request: HttpRequest) -> Result<StreamingHttpResponse, HttpError> {
        if request.method != "GET" {
            return Err(HttpError::adapter(NetworkError::Request));
        }
        let headers = request.headers.iter();
        let get = headers.fold(self.0.get(&request.url), |get, (name, value)| {
            get.header(name, value)
        });
        let get = get.config().timeout_global(Some(FILE_TOTAL)).build();
        let (head, body) = get.call().map_err(request_error)?.into_parts();
        let body = body.into_with_config().limit(MAX_FILE_BYTES).reader();
        let status = head.status.as_u16();
        Ok(StreamingHttpResponse::new(status, Box::new(Body(body))))
    }
}

/// The library error can hold the address of the request, so only its kind goes on.
struct Body<R>(R);

impl<R: Read> Read for Body<R> {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        self.0.read(bytes).map_err(|error| error.kind().into())
    }
}

fn send(agent: &ureq::Agent, request: &HttpRequest) -> Result<HttpResponse, HttpError> {
    let response = match request.method.as_str() {
        "GET" => {
            let headers = request.headers.iter();
            headers
                .fold(agent.get(&request.url), |get, (name, value)| {
                    get.header(name, value)
                })
                .call()
        }
        "POST" => {
            let headers = request.headers.iter();
            headers
                .fold(agent.post(&request.url), |post, (name, value)| {
                    post.header(name, value)
                })
                .send(request.body.as_deref().unwrap_or_default())
        }
        _ => return Err(HttpError::adapter(NetworkError::Request)),
    };
    let mut response = response.map_err(request_error)?;
    let status = response.status();
    let body = response
        .body_mut()
        .with_config()
        .limit(MAX_ANSWER_BYTES)
        .read_to_vec();
    let body = match body {
        Ok(body) => body,
        // The status alone still tells the client what to do.
        Err(_) if !status.is_success() => Vec::new(),
        Err(error) => return Err(request_error(error)),
    };
    Ok(HttpResponse::new(status.as_u16(), body))
}

/// The library error can hold the address of the request, so it does not leave this file.
fn request_error(error: ureq::Error) -> HttpError {
    match error {
        ureq::Error::Timeout(_) => HttpError::timeout(NetworkError::Request),
        ureq::Error::Io(error) if error.kind() == std::io::ErrorKind::TimedOut => {
            HttpError::timeout(NetworkError::Request)
        }
        _ => HttpError::adapter(NetworkError::Request),
    }
}

#[cfg(test)]
mod tests {
    use tokio::net::TcpListener;

    use super::*;

    #[tokio::test]
    async fn an_address_that_does_not_answer_gives_the_next_one_its_turn() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let open = listener.local_addr().unwrap();
        let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let refused = closed.local_addr().unwrap();
        drop(closed);

        let stream = reach([refused, open].into_iter()).await.unwrap();
        assert_eq!(stream.peer_addr().unwrap(), open);
        assert_eq!(
            reach([refused].into_iter()).await.err(),
            Some(NetworkError::Connect)
        );
    }
}

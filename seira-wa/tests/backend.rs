#[expect(dead_code, reason = "tests/engine.rs uses the rest")]
mod fake;

use std::sync::Arc;
use std::time::Duration;

use fake::{Call, FakeBackend, Then};
use seira_wa::backend::{Backend, BackendError, Code};
use seira_wa::command::Command;
use seira_wa::unavailable::UnavailableBackend;
use tokio::sync::mpsc;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

const NUMBER: &str = "n1";
const PHONE: &str = "10000000000";
const QR_TTL: Duration = Duration::from_secs(20);
const PAIRING_TTL: Duration = Duration::from_secs(160);
const SCAN: Then = Then::LinkedAfter(Duration::from_secs(5));

fn no_code(_: Code) {
    panic!("the backend issued a code");
}

#[tokio::test(start_paused = true)]
async fn link_qr_hands_over_each_code_when_it_is_issued() {
    let backend = FakeBackend::linking(&[
        ("2@first", QR_TTL, Then::Expires),
        ("2@second", QR_TTL, Then::Expires),
        ("2@third", QR_TTL, SCAN),
    ]);
    let start = Instant::now();
    let mut codes = Vec::new();

    let result = backend
        .link_qr(CancellationToken::new(), NUMBER, |code| {
            codes.push((
                start.elapsed().as_secs(),
                code.value().to_owned(),
                code.expires_in_secs(),
            ));
        })
        .await;

    assert_eq!(result, Ok(()));
    assert_eq!(
        codes,
        [
            (0, "2@first".to_owned(), 20),
            (20, "2@second".to_owned(), 20),
            (40, "2@third".to_owned(), 20),
        ]
    );
    assert_eq!(start.elapsed(), Duration::from_secs(45));
    assert_eq!(
        backend.calls(),
        [Call::LinkQr {
            number: NUMBER.into()
        }]
    );
}

#[tokio::test(start_paused = true)]
async fn link_code_hands_over_the_pairing_code() {
    let backend = FakeBackend::linking(&[("ABCD-EFGH", PAIRING_TTL, SCAN)]);
    let mut codes = Vec::new();

    let result = backend
        .link_code(CancellationToken::new(), NUMBER, PHONE, |code| {
            codes.push(code)
        })
        .await;

    assert_eq!(result, Ok(()));
    assert_eq!(codes, [Code::pairing("ABCD-EFGH", PAIRING_TTL).unwrap()]);
    assert_eq!(
        backend.calls(),
        [Call::LinkCode {
            number: NUMBER.into(),
            phone: PHONE.into()
        }]
    );
}

#[tokio::test(start_paused = true)]
async fn link_ends_with_code_expired_when_the_last_code_expires() {
    let qr = FakeBackend::linking(&[
        ("2@first", QR_TTL, Then::Expires),
        ("2@last", QR_TTL, Then::LinkedAfter(QR_TTL)),
    ]);
    let start = Instant::now();
    let result = qr.link_qr(CancellationToken::new(), NUMBER, |_| {}).await;
    assert_eq!(result, Err(BackendError::CodeExpired));
    assert_eq!(start.elapsed(), QR_TTL * 2);

    let pairing = FakeBackend::linking(&[("ABCD-EFGH", PAIRING_TTL, Then::Expires)]);
    let start = Instant::now();
    let result = pairing
        .link_code(CancellationToken::new(), NUMBER, PHONE, |_| {})
        .await;
    assert_eq!(result, Err(BackendError::CodeExpired));
    assert_eq!(start.elapsed(), PAIRING_TTL);
}

#[tokio::test(start_paused = true)]
async fn cancel_ends_a_link_on_another_task_and_stops_its_codes() {
    let backend = Arc::new(FakeBackend::linking(&[
        ("2@first", QR_TTL, Then::Expires),
        ("2@second", QR_TTL, SCAN),
    ]));
    let cancel = CancellationToken::new();
    let (sender, mut codes) = mpsc::unbounded_channel();
    let start = Instant::now();
    let link = tokio::spawn({
        let (backend, cancel) = (Arc::clone(&backend), cancel.clone());
        async move {
            backend
                .link_qr(cancel, NUMBER, move |code| sender.send(code).unwrap())
                .await
        }
    });

    assert_eq!(codes.recv().await.unwrap().value(), "2@first");
    cancel.cancel();

    assert_eq!(link.await.unwrap(), Err(BackendError::Cancelled));
    assert_eq!(codes.recv().await, None);
    assert_eq!(start.elapsed(), Duration::ZERO);
}

#[tokio::test(start_paused = true)]
async fn cancel_ends_link_code_and_logout() {
    let minute = Duration::from_secs(60);
    let half = minute / 2;
    let cancel_after_half = || {
        let cancel = CancellationToken::new();
        let trigger = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(half).await;
            trigger.cancel();
        });
        cancel
    };

    let start = Instant::now();
    let result = FakeBackend::linking(&[("ABCD-EFGH", minute, Then::Expires)])
        .link_code(cancel_after_half(), NUMBER, PHONE, |_| {})
        .await;
    assert_eq!(result, Err(BackendError::Cancelled));
    assert_eq!(start.elapsed(), half);

    let start = Instant::now();
    let result = FakeBackend::logging_out(minute, Ok(()))
        .logout(cancel_after_half(), NUMBER)
        .await;
    assert_eq!(result, Err(BackendError::Cancelled));
    assert_eq!(start.elapsed(), half);
}

#[tokio::test(start_paused = true)]
async fn logout_returns_the_typed_result_of_the_client() {
    for want in [
        Ok(()),
        Err(BackendError::NotLinked),
        Err(BackendError::RateLimited),
    ] {
        let backend = FakeBackend::logging_out(Duration::ZERO, want);
        let got = backend.logout(CancellationToken::new(), NUMBER).await;
        assert_eq!(got, want);
        assert_eq!(
            backend.calls(),
            [Call::Logout {
                number: NUMBER.into()
            }]
        );
    }
}

#[tokio::test(start_paused = true)]
async fn a_code_outside_the_wire_contract_is_not_handed_over() {
    let result = FakeBackend::linking(&[("", QR_TTL, SCAN)])
        .link_qr(CancellationToken::new(), NUMBER, no_code)
        .await;
    assert_eq!(result, Err(BackendError::Failed));

    let result = FakeBackend::linking(&[("abcd-efgh", PAIRING_TTL, SCAN)])
        .link_code(CancellationToken::new(), NUMBER, PHONE, no_code)
        .await;
    assert_eq!(result, Err(BackendError::Failed));
}

#[tokio::test]
async fn the_unavailable_backend_fails_every_call() {
    let backend = UnavailableBackend;
    let cancel = CancellationToken::new();
    let want = Err(BackendError::Unavailable);

    assert_eq!(backend.link_qr(cancel.clone(), NUMBER, no_code).await, want);
    assert_eq!(
        backend
            .link_code(cancel.clone(), NUMBER, PHONE, no_code)
            .await,
        want
    );
    assert_eq!(backend.logout(cancel.clone(), NUMBER).await, want);

    let to = r#""id":"r1","number":"n1","chat":"1@g.us""#;
    let send = format!(r#"{{"type":"send",{to},"text":"hi"}}"#);
    let Ok(Command::Send(send)) = Command::parse(&send) else {
        panic!("not send");
    };
    assert!(backend.send(cancel.clone(), &send).await.is_err());
    let revoke = format!(r#"{{"type":"revoke",{to},"message":"A"}}"#);
    let Ok(Command::Revoke(revoke)) = Command::parse(&revoke) else {
        panic!("not revoke");
    };
    assert_eq!(backend.revoke(cancel.clone(), &revoke).await, want);
    let download = r#"{"type":"download","id":"r1","number":"n1","ref":"ab","path":"/a"}"#;
    let Ok(Command::Download(download)) = Command::parse(download) else {
        panic!("not download");
    };
    assert_eq!(backend.download(cancel, &download).await, want);
}

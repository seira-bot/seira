use std::cell::Cell;
use std::sync::Arc;
use std::time::Duration;

use seira_wa::ack::{Gate, STORE_TIMEOUT, Unconfirmed};
use seira_wa::command::Outcome;
use seira_wa::stdio::FrameError;
use tokio::task::JoinHandle;
use tokio::time::{Instant, sleep};

const TICK: Duration = Duration::from_millis(1);

fn sent() -> Result<(), FrameError> {
    Ok(())
}

/// Delivers `e1` of `n1` on a task, and returns when it waits for an answer.
async fn deliver(gate: &Arc<Gate>) -> JoinHandle<Result<(), Unconfirmed>> {
    let gate = Arc::clone(gate);
    let delivery = tokio::spawn(async move { gate.deliver("n1", "e1", sent).await });
    tokio::task::yield_now().await;
    delivery
}

#[tokio::test(start_paused = true)]
async fn confirms_only_after_the_server_has_the_message() {
    for outcome in [Outcome::Stored, Outcome::Duplicate, Outcome::Discarded] {
        let gate = Arc::new(Gate::default());
        let delivery = deliver(&gate).await;
        sleep(STORE_TIMEOUT - TICK).await;
        assert!(!delivery.is_finished(), "{outcome:?}");
        assert!(gate.resolve("n1", "e1", outcome));
        assert_eq!(delivery.await.unwrap(), Ok(()), "{outcome:?}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_failed_store_does_not_confirm() {
    let gate = Arc::new(Gate::default());
    let delivery = deliver(&gate).await;
    assert!(gate.resolve("n1", "e1", Outcome::Failed));
    assert!(!gate.resolve("n1", "e1", Outcome::Stored));
    assert_eq!(delivery.await.unwrap(), Err(Unconfirmed::NotStored));
}

#[tokio::test(start_paused = true)]
async fn silence_for_ten_seconds_does_not_confirm() {
    let gate = Gate::default();
    let start = Instant::now();
    let sends = Cell::new(0);
    let result = gate
        .deliver("n1", "e1", || {
            sends.set(sends.get() + 1);
            Ok(())
        })
        .await;
    assert_eq!(result, Err(Unconfirmed::Timeout));
    assert_eq!(start.elapsed(), Duration::from_secs(10));
    assert_eq!(sends.get(), 1);
    assert!(!gate.resolve("n1", "e1", Outcome::Stored));
}

#[tokio::test(start_paused = true)]
async fn an_answer_at_the_deadline_is_late() {
    let gate = Arc::new(Gate::default());
    let delivery = deliver(&gate).await;
    // Moves the clock without a turn for the delivery, so its place is still in the gate.
    tokio::time::advance(STORE_TIMEOUT).await;
    let late = gate.resolve("n1", "e1", Outcome::Stored);
    assert!(!late);
    assert_eq!(delivery.await.unwrap(), Err(Unconfirmed::Timeout));
}

#[tokio::test(start_paused = true)]
async fn an_event_that_was_not_sent_does_not_confirm() {
    let gate = Gate::default();
    let broken = || Err(FrameError::Write);
    let want = Err(Unconfirmed::NotSent(FrameError::Write));
    assert_eq!(gate.deliver("n1", "e1", broken).await, want);
    assert!(!gate.resolve("n1", "e1", Outcome::Stored));
}

#[tokio::test(start_paused = true)]
async fn an_answer_to_another_event_is_ignored() {
    let gate = Arc::new(Gate::default());
    let delivery = deliver(&gate).await;
    assert!(!gate.resolve("n2", "e1", Outcome::Stored));
    assert!(!gate.resolve("n1", "e2", Outcome::Stored));
    assert_eq!(delivery.await.unwrap(), Err(Unconfirmed::Timeout));
}

#[tokio::test(start_paused = true)]
async fn an_event_cannot_wait_twice() {
    let gate = Arc::new(Gate::default());
    let first = deliver(&gate).await;
    let unsent = || panic!("sent twice");
    assert_eq!(
        gate.deliver("n1", "e1", unsent).await,
        Err(Unconfirmed::Busy)
    );
    assert!(gate.resolve("n1", "e1", Outcome::Stored));
    assert_eq!(first.await.unwrap(), Ok(()));
}

#[tokio::test(start_paused = true)]
async fn a_dropped_delivery_frees_its_event() {
    let gate = Arc::new(Gate::default());
    let first = deliver(&gate).await;
    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());

    let again = deliver(&gate).await;
    assert!(gate.resolve("n1", "e1", Outcome::Stored));
    assert_eq!(again.await.unwrap(), Ok(()));
}

#[tokio::test(start_paused = true)]
async fn a_timeout_frees_its_event() {
    let gate = Gate::default();
    for _ in 0..2 {
        assert_eq!(
            gate.deliver("n1", "e1", sent).await,
            Err(Unconfirmed::Timeout)
        );
    }
}

#[tokio::test(start_paused = true)]
async fn an_answered_delivery_leaves_the_next_one_alone() {
    let gate = Arc::new(Gate::default());
    let first = deliver(&gate).await;
    assert!(gate.resolve("n1", "e1", Outcome::Failed));
    // Registered before the first delivery has had a turn to end.
    let mut second = std::pin::pin!(gate.deliver("n1", "e1", sent));
    let waits = std::future::poll_fn(|cx| std::task::Poll::Ready(second.as_mut().poll(cx))).await;
    assert!(waits.is_pending());
    assert_eq!(first.await.unwrap(), Err(Unconfirmed::NotStored));
    assert!(gate.resolve("n1", "e1", Outcome::Stored));
    assert_eq!(second.await, Ok(()));
}

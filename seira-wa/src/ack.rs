//! The rule that keeps a message safe: this process confirms a message to WhatsApp only after the
//! server says that it is in a durable store, or that it was dropped on purpose. In every other case
//! the message stays unconfirmed and WhatsApp sends it again.

use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::error::Error;
use std::fmt;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tokio::sync::oneshot;
use tokio::time::{Instant, timeout_at};

use crate::command::Outcome;
use crate::stdio::FrameError;

/// How long the server has to answer an event.
pub const STORE_TIMEOUT: Duration = Duration::from_secs(10);

/// Why a message must not be confirmed to WhatsApp.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unconfirmed {
    /// The server did not answer in time.
    Timeout,
    /// The server answered that it did not store the message.
    NotStored,
    /// The same event already waits for an answer.
    Busy,
    /// The event did not reach the server.
    NotSent(FrameError),
    /// The process stops.
    Stopped,
}

impl fmt::Display for Unconfirmed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Timeout => f.write_str("server did not confirm the message in time"),
            Self::NotStored => f.write_str("server did not store the message"),
            Self::Busy => f.write_str("event is already waiting for an answer"),
            Self::NotSent(error) => error.fmt(f),
            Self::Stopped => f.write_str("stopped"),
        }
    }
}

impl Error for Unconfirmed {}

#[derive(Clone, PartialEq, Eq, Hash)]
struct Key {
    number: String,
    event: String,
}

struct Waiting {
    deadline: Instant,
    answer: oneshot::Sender<Outcome>,
}

/// Pairs each event that needs storage with the server's answer.
#[derive(Default)]
pub struct Gate {
    waiting: Mutex<HashMap<Key, Waiting>>,
}

impl Gate {
    /// Sends an event with `send` and waits for the answer to it.
    ///
    /// `Ok` is the only result that permits a confirmation to WhatsApp. [`STORE_TIMEOUT`] starts
    /// before `send`, so a pipe that is stuck counts as silence. A caller that drops the future
    /// stops waiting. The server refuses an `eid` that it has seen and not answered, so a message that
    /// is delivered again needs a new one.
    pub async fn deliver(
        &self,
        number: &str,
        event: &str,
        send: impl FnOnce() -> Result<(), FrameError>,
    ) -> Result<(), Unconfirmed> {
        let deadline = Instant::now() + STORE_TIMEOUT;
        let mut place = self.wait_for(number, event, deadline)?;
        send().map_err(Unconfirmed::NotSent)?;
        match timeout_at(deadline, &mut place.answer).await {
            Ok(Ok(Outcome::Stored | Outcome::Duplicate | Outcome::Discarded)) => Ok(()),
            Ok(Ok(Outcome::Failed)) => Err(Unconfirmed::NotStored),
            // `resolve` drops the sender when the answer is late.
            Ok(Err(_)) | Err(_) => Err(Unconfirmed::Timeout),
        }
    }

    /// Passes the server's answer to the event that waits for it.
    ///
    /// Returns false when no event waits: the answer is for an unknown event, repeated or late.
    pub fn resolve(&self, number: &str, event: &str, outcome: Outcome) -> bool {
        let key = Key {
            number: number.to_owned(),
            event: event.to_owned(),
        };
        let Some(waiting) = self.lock().remove(&key) else {
            return false;
        };
        Instant::now() < waiting.deadline && waiting.answer.send(outcome).is_ok()
    }

    fn wait_for(
        &self,
        number: &str,
        event: &str,
        deadline: Instant,
    ) -> Result<Place<'_>, Unconfirmed> {
        let key = Key {
            number: number.to_owned(),
            event: event.to_owned(),
        };
        let (sender, answer) = oneshot::channel();
        match self.lock().entry(key.clone()) {
            Entry::Occupied(_) => return Err(Unconfirmed::Busy),
            Entry::Vacant(entry) => entry.insert(Waiting {
                deadline,
                answer: sender,
            }),
        };
        Ok(Place {
            gate: self,
            key,
            answer,
        })
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<Key, Waiting>> {
        self.waiting.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The place of one event in the gate. It is free again when this is dropped.
struct Place<'a> {
    gate: &'a Gate,
    key: Key,
    answer: oneshot::Receiver<Outcome>,
}

impl Drop for Place<'_> {
    fn drop(&mut self) {
        self.answer.close();
        let mut waiting = self.gate.lock();
        // After an answer the same event can wait again. That place is open, so it stays.
        if waiting
            .get(&self.key)
            .is_some_and(|other| other.answer.is_closed())
        {
            waiting.remove(&self.key);
        }
    }
}

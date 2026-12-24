//! Which linked numbers are connected: only the ones that the server says it has.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, PoisonError};
use std::time::Duration;

use tokio::sync::{Mutex, OwnedMutexGuard};
use tokio::task::JoinSet;
use tokio::time::{sleep, timeout};

use crate::backend::Events;
use crate::client::Network;
use crate::device::DeviceData;
use crate::event::{Event, State as LinkState};
use crate::feed::Feed;
use crate::live::Live;
use crate::session::Sessions;

/// The pause before the session store is read again after a failure.
const READ_AGAIN: Duration = Duration::from_secs(1);

pub(crate) struct Connections {
    sessions: Arc<Sessions>,
    network: Arc<Network>,
    state: Mutex<State>,
    turns: std::sync::Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

#[derive(Default)]
struct State {
    /// Present between `start` and `stop`.
    events: Option<Arc<dyn Events>>,
    /// The numbers that the server has. None until it says so.
    wanted: HashSet<String>,
    live: HashMap<String, Live>,
    /// The connections that begin or end now.
    changes: JoinSet<()>,
}

/// The right to use the device of a number. Two clients on one device would break its keys.
pub(crate) type Turn = OwnedMutexGuard<()>;

impl Connections {
    pub fn new(sessions: Arc<Sessions>, network: Arc<Network>) -> Self {
        Self {
            sessions,
            network,
            state: Mutex::default(),
            turns: std::sync::Mutex::default(),
        }
    }

    pub async fn start(&self, events: Arc<dyn Events>) {
        self.state.lock().await.events = Some(events);
    }

    pub async fn stop(&self, limit: Duration) {
        let State {
            live, mut changes, ..
        } = std::mem::take(&mut *self.state.lock().await);
        for kept in live.into_values() {
            changes.spawn(async move {
                if let Some(session) = kept.end().await {
                    let _ = session.bot.shutdown().await;
                }
            });
        }
        let _ = timeout(limit, async {
            while changes.join_next().await.is_some() {}
        })
        .await;
    }

    /// Connects these numbers and ends the connection of every other one. It does not wait for that.
    pub async fn serve_only(self: &Arc<Self>, wanted: HashSet<String>) {
        let mut state = self.state.lock().await;
        if state.events.is_none() {
            return;
        }
        while state.changes.try_join_next().is_some() {}
        let before = std::mem::replace(&mut state.wanted, wanted);
        let changed: Vec<_> = before
            .symmetric_difference(&state.wanted)
            .cloned()
            .collect();
        for number in changed {
            let connections = Arc::clone(self);
            state
                .changes
                .spawn(async move { connections.settle(&number).await });
        }
    }

    /// Waits until nothing else uses the device of the number.
    pub async fn turn(&self, number: &str) -> Turn {
        let turn = {
            let mut turns = self.turns.lock().unwrap_or_else(PoisonError::into_inner);
            Arc::clone(turns.entry(number.to_owned()).or_default())
        };
        turn.lock_owned().await
    }

    /// Brings the connection of a number to what the server asked for last.
    async fn settle(&self, number: &str) {
        let _turn = self.turn(number).await;
        self.begin(number).await;
        let unwanted = {
            let mut state = self.state.lock().await;
            let is_wanted = state.wanted.contains(number);
            (!is_wanted).then(|| state.live.remove(number)).flatten()
        };
        if let Some(kept) = unwanted
            && let Some(session) = kept.end().await
        {
            session.close().await;
        }
    }

    /// Connects the number, if the server has it and it is linked. The caller has its [`Turn`].
    async fn begin(&self, number: &str) {
        while self.waits(number).await {
            match self.sessions.find(number).await {
                Ok(Some(device)) => return self.connect(number, device).await,
                Ok(None) => return self.signed_out(number).await,
                Err(_) => sleep(READ_AGAIN).await,
            }
        }
    }

    /// Tells the server that a number it has is not linked, for example because the person removed the device while this
    /// process did not run.
    async fn signed_out(&self, number: &str) {
        let state = self.state.lock().await;
        if let Some(events) = &state.events
            && state.wanted.contains(number)
        {
            events.emit(&Event::Status {
                number,
                state: LinkState::LoggedOut,
                until: None,
            });
        }
    }

    /// The server has the number, and nothing connects it yet.
    async fn waits(&self, number: &str) -> bool {
        let state = self.state.lock().await;
        state.wanted.contains(number) && !state.live.contains_key(number)
    }

    /// Keeps the number connected from now on, if the server has it. The caller has its [`Turn`].
    pub async fn connect(&self, number: &str, device: DeviceData) {
        let mut state = self.state.lock().await;
        let Some(events) = state.events.clone() else {
            return;
        };
        if !state.wanted.contains(number) {
            return;
        }
        let feed = Feed::new(
            number.to_owned(),
            device.device_id(),
            Arc::clone(&self.sessions),
            events,
        );
        feed.introduce_stored(&device).await;
        let kept = Live::start(Arc::clone(&self.network), device, Arc::new(feed));
        state.live.insert(number.to_owned(), kept);
    }

    /// Takes the connection of a number away. The caller has the [`Turn`] of the number.
    pub async fn take(&self, number: &str) -> Option<Live> {
        self.state.lock().await.live.remove(number)
    }

    /// Reads the connection of a number. One that the server named just now can still have to begin.
    pub async fn read<T>(&self, number: &str, read: impl FnOnce(&Live) -> T) -> Option<T> {
        if self.waits(number).await {
            let _turn = self.turn(number).await;
            self.begin(number).await;
        }
        self.state.lock().await.live.get(number).map(read)
    }
}

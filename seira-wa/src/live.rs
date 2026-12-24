//! Keeps one linked number connected.
//!
//! The client connects again by itself after a break, and waits longer after each failure. This module
//! starts a new client only when WhatsApp ended the session of the old one, after a long pause.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{mpsc, watch};
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::{Instant, sleep, sleep_until};
use tokio_util::sync::CancellationToken;
use whatsapp_rust::types::events::Event as ClientEvent;
use whatsapp_rust::{Client, Jid as ClientJid, Timestamp};

use crate::client::{Network, Session, delete};
use crate::device::DeviceData;
use crate::event::{Event, State};
use crate::feed::Feed;
use crate::normalize;

/// The pause before a new client after WhatsApp ended a session, and its limit. It doubles each time.
const PAUSE: Duration = Duration::from_secs(60);
const LONGEST_PAUSE: Duration = Duration::from_secs(60 * 60);
/// WhatsApp sends a message that was not confirmed again only on a new connection. This is the pause before
/// that connection, and its limit. It doubles each time.
const RETRY: Duration = Duration::from_secs(30);
const LONGEST_RETRY: Duration = Duration::from_secs(15 * 60);
/// The shortest time between two reads of all groups and channels.
const REFRESH: Duration = Duration::from_secs(60);
/// How many posts of each channel are read after a connection.
const POSTS: u32 = 50;
/// How many groups one question to WhatsApp names.
const GROUPS: usize = 50;
/// How many reports may wait for the server. After that the events wait in the queue of the session.
const REPORTS: usize = 1024;

/// The client that serves a number now.
#[derive(Clone)]
pub enum Current {
    Starting,
    Open(Arc<Client>),
    /// WhatsApp refuses the number, or it removed the device.
    Refused,
}

/// A number that stays connected until [`Live::end`].
pub struct Live {
    pub feed: Arc<Feed>,
    client: watch::Receiver<Current>,
    stop: CancellationToken,
    task: JoinHandle<Option<Session>>,
}

impl Live {
    pub fn start(network: Arc<Network>, device: DeviceData, feed: Arc<Feed>) -> Self {
        let (sender, client) = watch::channel(Current::Starting);
        let stop = CancellationToken::new();
        let keeper = Keeper {
            network,
            device,
            feed: Arc::clone(&feed),
            client: sender,
            stop: stop.clone(),
        };
        Self {
            feed,
            client,
            stop,
            task: tokio::spawn(keeper.keep()),
        }
    }

    pub fn client(&self) -> watch::Receiver<Current> {
        self.client.clone()
    }

    /// Stops keeping the number connected. The session may still be open, and then the caller closes it.
    pub async fn end(self) -> Option<Session> {
        self.stop.cancel();
        self.task.await.ok().flatten()
    }
}

struct Keeper {
    network: Arc<Network>,
    device: DeviceData,
    feed: Arc<Feed>,
    client: watch::Sender<Current>,
    stop: CancellationToken,
}

/// Why nobody follows a session any more.
enum End {
    /// This process stops, or it signs the number out.
    Stopped,
    /// WhatsApp removed the device.
    Gone,
    /// WhatsApp refuses this version of the client. Only another build can connect.
    Outdated,
    /// WhatsApp ended the session. Another one can work after this time at the earliest.
    Refused(Duration),
}

impl Keeper {
    async fn keep(self) -> Option<Session> {
        let mut pause = PAUSE;
        loop {
            let start = Instant::now();
            let mut least = Duration::ZERO;
            let session = Session::start(&self.network, &self.device, None, Some(&self.feed));
            if let Ok(mut session) = session.await {
                self.client.send_replace(Current::Open(session.client()));
                let end = self.follow(&mut session).await;
                if matches!(end, End::Stopped) {
                    return Some(session);
                }
                self.client.send_replace(Current::Refused);
                let released = session.close().await;
                self.feed.keep_late();
                match end {
                    End::Gone => {
                        // The number can be linked again only after its keys are gone.
                        let _ = delete(&self.feed.sessions, &self.device, released).await;
                        self.feed.status(State::LoggedOut);
                        return None;
                    }
                    End::Outdated | End::Stopped => return None,
                    End::Refused(time) => least = time,
                }
            }
            if start.elapsed() > LONGEST_PAUSE {
                pause = PAUSE;
            }
            self.stop
                .run_until_cancelled(sleep(pause.max(least)))
                .await?;
            pause = LONGEST_PAUSE.min(pause * 2);
        }
    }

    /// Gives the events of a session to the server until the session ends, and then the ones that still wait.
    async fn follow(&self, session: &mut Session) -> End {
        let (reports, waiting) = mpsc::channel(REPORTS);
        // It ends with this call.
        let mut reporter = JoinSet::new();
        reporter.spawn(report(session.client(), Arc::clone(&self.feed), waiting));
        let end = self.watch(session, reports).await;
        if !matches!(end, End::Stopped) {
            // WhatsApp has the confirmation of these. No new session brings more until the server has read them.
            let reported = async { while reporter.join_next().await.is_some() {} };
            self.stop.run_until_cancelled(reported).await;
        }
        end
    }

    async fn watch(&self, session: &mut Session, reports: mpsc::Sender<Arc<ClientEvent>>) -> End {
        let feed = &self.feed;
        let client = session.client();
        // An event that has no place in `reports` yet. The next ones wait for it.
        let mut held = None;
        // It ends with this call.
        let mut tasks = JoinSet::new();
        tasks.spawn({
            let (client, feed) = (Arc::clone(&client), Arc::clone(feed));
            async move { feed.deliver_kept(&client).await }
        });
        let mut refresh = JoinSet::new();
        let mut refreshed: Option<Instant> = None;
        let mut connected = None;
        let mut retry = RETRY;
        let mut retried: Option<Instant> = None;
        let mut retry_at: Option<Instant> = None;
        loop {
            let event = tokio::select! {
                biased;
                () = self.stop.cancelled() => return End::Stopped,
                room = reports.reserve(), if held.is_some() => {
                    match (room, held.take()) {
                        (Ok(room), Some(event)) => room.send(event),
                        _ => return End::Refused(Duration::ZERO),
                    }
                    continue;
                }
                event = session.events.recv(), if held.is_none() => match event {
                    Some(event) => event,
                    None => {
                        // The queue was full, and that ended the session.
                        if connected == Some(true) {
                            feed.status(State::Disconnected);
                        }
                        return End::Refused(Duration::ZERO);
                    }
                },
                _ = &mut session.bot, if held.is_none() => return End::Refused(Duration::ZERO),
                () = feed.unconfirmed.notified(), if retry_at.is_none() => {
                    if retried.is_some_and(|last| last.elapsed() > 2 * LONGEST_RETRY) {
                        retry = RETRY;
                    }
                    retry_at = Some(Instant::now() + retry);
                    continue;
                }
                () = sleep_until(retry_at.unwrap_or_else(Instant::now)), if retry_at.is_some() => {
                    retry_at = None;
                    retried = Some(Instant::now());
                    retry = LONGEST_RETRY.min(retry * 2);
                    client.reconnect_immediately().await;
                    continue;
                }
            };
            match normalize::connection(&feed.number, &event, now()) {
                Some(Event::Status {
                    state: State::LoggedOut,
                    ..
                }) => {
                    // `LoggedOut` follows after the keys are deleted.
                    feed.status(State::Disconnected);
                    return End::Gone;
                }
                Some(status) => {
                    let is_connected = matches!(&*event, ClientEvent::Connected(_));
                    // The client reports every try to connect again.
                    let repeated =
                        matches!(&*event, ClientEvent::Disconnected(_)) && connected == Some(false);
                    if is_connected {
                        feed.introduce(&client);
                    }
                    if !repeated {
                        feed.emit(&status);
                    }
                    connected = Some(is_connected);
                    refresh.abort_all();
                    if is_connected {
                        feed.deliver_again();
                        let wait = refreshed.map_or(Duration::ZERO, |last| {
                            REFRESH.saturating_sub(last.elapsed())
                        });
                        refreshed = Some(Instant::now() + wait);
                        let (client, feed) = (Arc::clone(&client), Arc::clone(feed));
                        refresh.spawn(async move {
                            store_history_again(&client, &feed).await;
                            sleep(wait).await;
                            read_again(&client, &feed).await;
                        });
                    }
                }
                None => {
                    held = Some(event);
                    continue;
                }
            }
            match &*event {
                ClientEvent::LoggedOut(_) | ClientEvent::StreamReplaced(_) => {
                    return End::Refused(Duration::ZERO);
                }
                ClientEvent::TemporaryBan(ban) => {
                    return End::Refused(Duration::from_secs(ban.expire.as_secs()));
                }
                ClientEvent::ClientOutdated(_) => return End::Outdated,
                _ => {}
            }
        }
    }
}

pub(crate) fn now() -> Timestamp {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    let seconds = now.map_or(0, |now| now.as_secs());
    Timestamp::from_secs(seconds as i64).unwrap_or_default()
}

/// Gives the reports to the server one by one, in their order.
async fn report(
    client: Arc<Client>,
    feed: Arc<Feed>,
    mut reports: mpsc::Receiver<Arc<ClientEvent>>,
) {
    feed.report_late(&client).await;
    while let Some(event) = reports.recv().await {
        match &*event {
            // One notice of WhatsApp can hold more than one change.
            ClientEvent::GroupUpdate(update) if update.action_index == 0 => {
                read_groups(&client, &feed, std::slice::from_ref(&update.group_jid)).await;
            }
            event => feed.report(&client, event).await,
        }
    }
}

/// Tries the parts of the history again that the server did not store. The phone offers each part once.
async fn store_history_again(client: &Arc<Client>, feed: &Feed) {
    let retained = feed.sessions.retained(feed.device_id).await;
    for key in retained.unwrap_or_default() {
        // The offers that follow keep their tries when the connection or the process ends.
        if feed.has_ended() || !client.is_logged_in() {
            return;
        }
        if let Ok(Some(offer)) = feed.sessions.begin_try(feed.device_id, &key).await {
            // The hook deletes an offer that is stored.
            let _ = client.replay_history_sync_notification(&key, &offer).await;
        }
    }
}

/// Reads the details of every group and channel, and the recent posts of each channel. The client
/// acknowledges a post before anyone has it, so a break can lose one. A reaction to a post comes to nobody.
async fn read_again(client: &Client, feed: &Feed) {
    if let Ok(groups) = client.groups().list_participating().await {
        let groups: Vec<ClientJid> = groups.into_iter().map(|group| group.id).collect();
        for groups in groups.chunks(GROUPS) {
            read_groups(client, feed, groups).await;
        }
    }
    let Some(account) = feed.account(client) else {
        return;
    };
    let channels = client.newsletter().list_subscribed().await;
    for channel in channels.unwrap_or_default() {
        let Some(details) = normalize::newsletter(&channel) else {
            continue;
        };
        if feed.newsletter(&details).await.is_err() {
            continue;
        }
        let posts = client
            .newsletter()
            .get_messages(&channel.jid, POSTS, None)
            .await;
        for post in posts.unwrap_or_default() {
            if let Some(post) = normalize::post(&channel.jid, &post, &account) {
                let _ = feed.newsletter(&post).await;
            }
        }
    }
}

async fn read_groups(client: &Client, feed: &Feed, groups: &[ClientJid]) {
    let Some(account) = feed.account(client) else {
        return;
    };
    let found = client.groups().fetch_metadata_batch(groups).await;
    for group in found.unwrap_or_default() {
        if let whatsapp_rust::GroupMetadataResult::Found(group) = group
            && let Some(group) = &normalize::group(&group, &account)
        {
            feed.emit(&Event::Group {
                number: &feed.number,
                group,
            });
        }
    }
}

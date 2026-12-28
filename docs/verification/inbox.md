# The Inbox on every plan

`server/place-inbox.e2e.test.ts` boots this computer's server and My Cloud's with the synthetic Claude CLI, and on each:

1. An empty inbox answers with no rows, not 404.
2. A bot's approval and question, in two threads at once, are listed with count 2, each labelled with its thread.
3. An answer through the row's own conversation reaches the bot, its turn goes on and the count clears. A second answer to
   the same card is refused.
4. `message_person` arrives as one line, one row and one notification, adds nothing to the count, and a reply reaches the bot.
5. A question left by `NEEDS INPUT:` that the person writes past leaves Needs you and stops marking the thread as
   waiting on the person; its card stays open to answer.

On My Cloud it also checks that nobody connects as a guest, that a bot's shell reads nothing, and that a guest's conversation
left behind reaches the owner labelled, with its news kept away.

```sh
pnpm exec vitest run server/place-inbox.e2e.test.ts
```

## One number

`src/components/board/needs-you-count.test.ts` puts a question, a failed hand-off, a failed run, a todo with no bot and a
line of news in one place, and reads the Inbox, the Board and `GET /api/inbox/count` through their routes. All three say 3,
and 2 after one answer. `server/today.test.ts` checks that a team member's list holds nothing of another person's question,
and that a failed hand-off or run leaves once its person goes on in the same conversation and the bot finishes.
`server/routine-recovery.e2e.test.ts` checks the same for a run on a running server.

```sh
pnpm exec vitest run src/components/board/needs-you-count.test.ts server/today.test.ts
```

## The panel

`src/components/inbox/InboxReading.dom.test.ts` drives the panel as a tab: its count and close, three-line rows with a
question's choices and the recommended one marked, the search, a line read in full with "n of m" and its steps, the bot's
words before it drawn as the chat's Markdown, and a question answered with its choice cards, a number key and a note through
`/api/threads/<id>/respond`, after which the next line opens, or the list when none is left. A password or a sign-in is keyed
by its own card kind and answered with the chat's own card for it.

```sh
pnpm exec vitest run src/components/inbox/InboxReading.dom.test.ts src/components/inbox/InboxPanel.dom.test.ts src/components/inbox/InboxEverywhere.dom.test.ts
```

## Every event

**Show every event** in the Inbox options lists the notifications the server already keeps for this person
(`GET /api/notifications`, last 500) under **For your info**. The panel merges them; the server's Inbox does not change.

- `src/lib/notification-preferences.test.ts`: the choice is kept on the device, and a device that had the older
  Notifications feed on starts with it on.
- `src/components/inbox/inbox-events.test.ts`: an event the Inbox already lists, as a line, a question, a failure or a
  settled line it still returns, is left out, against rows the real server code builds. The server returns at most 200
  lines, so an event older than those can show again. An ask shows as read once
  the server's Needs you list is read and has no question in that conversation; until then it stays unread.
- `src/components/inbox/InboxEveryEvent.dom.test.ts`: off shows the Inbox as before, on adds one row per event, the
  Needs you number stays, the bot filter covers lines and events, and opening an event reads it. One
  reply has one row: an unread event stands for its thread. **Mark all as read** shows while the
  server has any unread event, an answered ask included.
- `server/host/settled-asks.test.ts`: the server reads an ask's notifications for everyone when the ask settles (allowed,
  denied, answered, stopped, timed out, or its conversation in the Trash or deleted), and at the start those that settled
  before. An ask that still waits stays unread, also when another ask in its conversation settles.
  `server/card-answerers.e2e.test.ts` checks it on a running server, for a chat and for a routine's report.

```sh
pnpm exec vitest run src/lib/notification-preferences.test.ts src/components/inbox/inbox-events.test.ts src/components/inbox/InboxEveryEvent.dom.test.ts server/host/settled-asks.test.ts server/card-answerers.e2e.test.ts
```

## Unread replies

A thread with an unread reply is one row under **For your info**. The panel builds it from the threads the app already has.
A line that is not done stands for its thread, unless the server says that another reply waits there (`beside` on the line,
`unreadReply` for the inbox's own conversation). When the server does not say, both rows show: a second row is better than a
lost reply.

- `src/components/inbox/inbox-threads.test.ts`: which threads get a row. A thread under **Needs you**, an archived one and
  one whose reply is already a line or an event get none.
- `src/components/inbox/InboxUnreadThreads.dom.test.ts`: the row appears and leaves, the Needs you number stays, one row with
  **Show every event** on. **Mark all as read** reads the threads that the Inbox shows, and no others.
- `server/host/inbox-beside.test.ts`: what else is unread next to a line. The tests of the two inboxes,
  `server/host/place-inbox.test.ts` and `server/host/person-inbox.test.ts`, check it on real lines: a new reply after an answer has its own row.

```sh
pnpm exec vitest run src/components/inbox/inbox-threads.test.ts src/components/inbox/InboxUnreadThreads.dom.test.ts server/host/inbox-beside.test.ts server/host/place-inbox.test.ts server/host/person-inbox.test.ts
```

## The rail, in a real build

`scripts/verify-place-inbox-rail.mjs` runs the packaged app, production main process and all, on a GitHub macOS runner
(the `inbox-rail-check.yml` workflow, which lives only on the `ci/inbox-rail-check` branch and runs on a push there or by hand). It refuses to run anywhere else,
because it edits `/etc/hosts` and trusts a throwaway certificate. A synthetic Admin and synthetic Clouds answer at their real
addresses over real TLS, and a bot on the synthetic Claude CLI asks a real question on the real local server.

1. The app signs in, and the rail lists this computer and both Clouds.
2. A Cloud never opened on this computer is asked in the background, with the session the app paired by itself. Nothing waits,
   so its tile stays quiet.
3. Lines waiting there fire "{name}: needs you" and the dot. The dot is gone while that place is on screen, and back on leaving.
4. Once the Admin says a Cloud sleeps it is not asked over a whole poll, and it keeps its last number. Awake again with nothing
   waiting, its label and dot clear.
5. A Cloud asleep from the start receives no request in the whole run.
6. While the window shows a Cloud, this computer's tile fires for the question on the local server.

It proves the app's side of the Admin's word. It has not run against a real Cloud, a real sleep or a real wake. The watch's
own rules are in `electron/place-inbox-watch.node-test.mjs`.

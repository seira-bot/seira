# iOS companion architecture

The iOS app is a thin, native client for the Seira instance running on
your Mac. The Mac remains the only machine that persists agent processes,
credentials, SQLite data, transcripts, and computers. The iPhone trusts a Mac
by scanning the QR code shown in desktop **Settings → Phone & devices**; it does not need
a Seira account of its own.

## Use My Cloud on your phone

With Seira Cloud, pair the phone with your Cloud instead of your computer, and
it keeps working while the computer is off.

1. Install Seira on your phone from the App Store or Google Play.
2. In the desktop app, open the menu under your name and choose **Connect
   your phone · to your Cloud (always on)**. (**Settings → Phone & devices** on the Cloud's own
   page does the same.) The app opens your Cloud in its
   window, at the Cloud's phone pairing.
3. Choose **Create pairing code** and scan the QR code with the phone app.

On your computer, **Connect your phone** offers your Cloud first and this
computer second, once your plan is paid and your Cloud is Ready. Until the Cloud
is Ready it offers only *to this computer*, with a note that the Cloud will show
there. With the Cloud open in the app window, the entry reads *to your Cloud*
and pairs with it directly. On another server it pairs with that server, and it
is shown only to a session allowed to make pairing codes there.

## Current status

The first version includes:

- QR-first pairing from desktop **Settings → Phone & devices**, with the computer name
  confirmed on the iPhone before it connects.
- Hosted HTTPS for the default QR after the desktop owner enables it, with
  dedicated Tailscale and trusted-local QR routes only after an explicit
  choice.
- Nearby computers, a manual address, and a six-digit code under **Other ways
  to connect** when the QR path is unavailable.
- Secure per-device trust, device listing, and revocation.
- Multiple saved computers with a one-tap switcher. Each pairing has its own
  Keychain credential, and only the selected computer is connected at a time.
- Bot and room lists, paged transcripts, sending, interruption, and unread
  state.
- Approvals and questions, including narrow “always allow” grants.
- Resumable SSE, streamed reply text, reconnect hydration. The loopback-only VPS SSH viewer remains desktop-only.
- On-demand stills of a bot's Local VM, idle or working, for a phone the
  computer owner has allowed computer access.
- Markdown rendering and Keychain storage for the phone's pairing trust.
- Secure completion of supported credential-request cards using iOS Password
  AutoFill and QR-pinned HPKE encryption. Apple Passwords/iCloud Keychain is
  sufficient; 1Password, Bitwarden, and other AutoFill providers are optional.

Alerts work while the app is open or for the short period it remains connected
after moving to the background. Once iOS suspends or closes the app, new alerts
cannot arrive. Closed-app push delivery, voice, and App Store release
automation are not part of this version. The optional hosted transport connects
to the user's own computer; it is not a cloud transcript store and cannot wake
a terminated iOS app.

The Mac must be running Seira and must not be asleep. Desktop
**Settings → Phone & devices** offers an off-by-default **Keep this computer awake**
switch that prevents system sleep while device access is on; the display may
still turn off. A sleeping or powered-off computer cannot receive phone
requests or run its local routines, including through the optional hosted
transport.

## Markdown

Bot and room replies are rendered. Messages the person typed stay literal.

Rendered blocks are paragraphs, headings, lists, task lists, quotes, thematic
rules, fenced code, and top-level tables indented by at most three spaces. A
table inside a list item, a blockquote, or a fence stays text or code, as
does a row indented by four spaces or a tab. Inline emphasis, code,
strikethrough, and links use Foundation attributed text. A table scrolls
horizontally inside the bubble. A task item shows a checkbox, and an ordered
task keeps its number beside that checkbox.

The in-app spoken form reads each table row and each task's words. It skips a
delimiter-only paragraph and the checkbox token. Closed-app voice is not part
of this version.

## Runtime architecture

```text
 iPhone (pairing trust in Keychain; credential plaintext only while editing)
       │                         │
       │ trusted LAN/Tailscale   │ optional hosted HTTPS
       ▼                         ▼
 sidecar :8810          Cloudflare Tunnel (outbound connector)
                                 │
                                 ▼
                        guardian gateway 127.0.0.1:8812
                                 │ exact per-launch socket/pipe
                                 └──────────────┐
                                                ▼
 companion sidecar (pairing auth, default-deny allowlist,
 response/SSE scrubbing, authenticated endpoint refresh;
 credential ciphertext only)
            │ loopback only
            ▼
 Seira harness :8799
   HTTP API + event stream
   agent processes and approvals
            │ private Electron utility-process channel
            ▼
 OS-encrypted desktop credential store
            │
            ▼
 SQLite message store + local configuration
```

There are three deliberately separate trust surfaces:

| Surface | Bind | Purpose |
|---|---|---|
| Harness | `127.0.0.1:8799` | Existing app API; remains loopback-only |
| Companion | `0.0.0.0:8810` | Paired native devices; authenticated and allowlisted |
| Companion control | `127.0.0.1:8811` | Start pairing, cancel pairing, list devices, revoke |
| Hosted gateway | `127.0.0.1:8812` | Guardian-owned route to one exact sidecar generation |

The desktop app owns the sidecar lifecycle through
`electron/companion.mjs`. The renderer only receives narrow IPC operations; it
does not fetch the control port directly. Every control route needs a token
the app makes for each sidecar launch and hands over Electron's private port,
so a page served from `127.0.0.1:8811` itself, as a bot's browser could open
it, cannot start pairing or change a device's access. A standalone sidecar
prints its pairing page link with that token.

## SQLite compatibility

SQLite does not move onto the phone. It is an implementation detail behind the
harness API:

- `server/message-db.ts` and `server/store.ts` persist and page transcripts.
- The phone asks for `GET /api/bots?messages=50` and
  `GET /api/threads/:threadId/messages?before=…&limit=50`.
- SQLite ordering and cursors are therefore tested at the server boundary,
  while the Swift package tests decoding and prepend/deduplication using
  responses captured through the real sidecar.
- A storage migration may change the bytes on disk without changing the app.
  If an API payload changes, capture with
  `node scripts/capture-companion-fixtures.mjs --out <empty folder>` and copy
  only the changed keys into the phone app fixtures. Those fixtures are trimmed,
  and some are written by hand, so a capture over them breaks the phone tests.

The sidecar keeps its device registry in `~/.seira/devices.json`. That is
security state owned by the network boundary, not transcript data, so it does
not belong in the message database.

## Connectivity

### Same Wi-Fi

The QR code is still the primary path on the same Wi-Fi. If it is unavailable,
the user can open **Other ways to connect** and choose a nearby computer or
enter the address shown in desktop Settings → Phone & devices. Nearby discovery does not
run until the user opens that fallback.

Nearby discovery uses Bonjour and direct LAN traffic. Use it only on a network
you trust.

Choosing a nearby computer or manually entering a LAN address is therefore an
explicit fallback. Once the app is using a hosted or Tailscale route,
automatic reconnection stays within those protected transports. Moving back to
direct LAN requires choosing that computer or address again.

### Tailscale

Tailscale is an optional route away from home and on Wi-Fi networks that
isolate clients. In desktop **Settings → Phone & devices**, open **More ways
in** and turn **Tailscale** on: until you do, the app never runs Tailscale.
Install or open Tailscale on both devices, sign in to the same tailnet and
leave MagicDNS enabled, then choose **Pair a device**. Seira places the
computer's tailnet name in the QR beside its other ways in; it never silently
replaces the default route. Manual entry remains available as a fallback.

With the switch on, the link also answers on this computer's tailnet address
(found by Tailscale's own interface, never by a 100.64/10 address alone),
and the app asks Tailscale for the computer's MagicDNS name once: when you turn
the switch on, and again only when you choose **Check again**. It runs only
Tailscale's command-line tool (`tailscale status --json`), never the macOS app's
executable: with only the app installed it asks you to choose **Install CLI** in
the Tailscale app's settings. It never opens the Tailscale app or signs it in. The
URL is `http://<computer>.<tailnet>.ts.net:8810`, encrypted and authenticated
by WireGuard inside the tailnet. Use the MagicDNS name rather than the
`100.64.0.0/10` address: App Transport Security exceptions are domain-based,
and `ios/project.yml` narrowly allows insecure HTTP for `ts.net` subdomains.
Turning the switch off stops answering on the tailnet address; it never changes
anything in your Tailscale.

Each way in (Same Wi-Fi, Anywhere through Seira, Tailscale, the HTTPS
address) is its own switch and stays off until you turn it on. While nothing is
paired and no code is open, the phone link sleeps: nothing listens and there is
no relay connection. A desktop that is only a client of another computer starts
none of it.

Tailscale is optional. The direct path does not use a Seira-operated
relay or create a cloud copy of local transcript data.

### Optional hosted HTTPS

In desktop **Settings → Phone & devices**, **Use your phone anywhere** accepts a
passwordless email code and provisions one HTTPS address for that computer.
This desktop sign-in is only for hosted HTTPS. The iPhone never signs in; it
trusts the computer through the same pairing QR. Nearby, manual, and Tailscale
connections continue to work without an account.

The desktop runs an outbound connector to Cloudflare, so no inbound router
configuration or Tailscale installation is required. The hosted address is
included in a pairing invitation only after it is ready. The default setup
waits for that HTTPS address instead of silently substituting Tailscale;
Tailscale pairing remains an explicit choice in its own optional card.

The address is held only while something needs it. The desktop creates it
when you sign in, choose Retry, or start pairing (a few seconds under the
"Creating secure remote access" spinner), keeps it while any phone or desktop
is paired, and gives it back one to four hours after Phone & devices shows
nothing paired and no pairing open. The next pairing gets the same address
back. If no HTTPS address is free, the panel says when to try again, and
Wi-Fi or Tailscale pairing still works.

Cloudflare terminates and proxies the encrypted connection to the connector.
The Seira control plane stores account and installation metadata plus
opaque tunnel/DNS identifiers in D1, but not bots, transcripts, approvals,
screen frames, pairing tokens, or connector tokens. See `docs/ios-privacy.md`
for data and deletion details.

The connector does not point at the reusable LAN port. Electron launches one
private sidecar socket (or Windows pipe) and a guardian that owns both the
fixed loopback gateway and `cloudflared`. If Electron or that sidecar exits,
the guardian first makes forwarding unavailable, confirms the connector is
dead, and only then releases the gateway. Another process that later binds a
local port cannot inherit the public route.

The hop from this computer to Cloudflare runs on the home upload,
uncompressed, so the sidecar gzips JSON replies of 1 KB or more on that
private socket when the phone accepts gzip. The event stream, file downloads
and the LAN port are sent as they always were.

## Pairing and device security

1. On the Mac, open **Settings → Phone & devices** and choose **Pair a phone**. The app
   starts device access as part of setup.
2. On the iPhone, choose **Connect my computer** and scan the QR.
3. Confirm the computer name and the displayed transport — **HTTPS connection**,
   **Tailscale connection**, or **Trusted local connection**. The phone stores
   its trust securely in Keychain; no iPhone account is required. A camera QR
   also pins that computer's public credential-encryption key. Manual and old
   pairings can still chat, but must scan a fresh QR before entering a key on
   the phone.
4. If scanning is unavailable, open **Other ways to connect** for a nearby
   computer, manual address, or six-digit code.
5. Revoking the phone on the Mac removes its access and lets it pair again.

To add another Mac, open the iPhone app's **Settings → Computers → Connect another computer**
and scan that Mac's QR. The existing computer stays usable if
the new pairing fails or is cancelled. Switching computers replaces the live
event stream and in-memory chat state, but keeps every saved pairing; removing
one computer deletes only that computer's Keychain credential from the phone.
An app upgrade migrates the previous single saved pairing automatically.

The Mac must remain awake with Seira running for chats, approvals, and
routines to work, including through hosted HTTPS or Tailscale.

After pairing, the phone periodically reads the authenticated, sidecar-owned
`GET /api/companion/endpoints` snapshot. This lets an existing phone learn a
new hosted address—or its withdrawal—without another pairing ceremony. The
route never reaches the harness and returns only the computer name plus a
bounded list of connection origins.

A Seira account is not required for nearby, manual, or Tailscale
connections. Only the desktop owner signs in when enabling the optional hosted
HTTPS route; the iPhone always uses the same QR trust flow.

### Secure credential entry

This is Password AutoFill, not a password-vault integration. A native
`SecureField` marked as a password lets the user explicitly choose Apple
Passwords or any enabled third-party AutoFill provider. SeiraMobile does
not enumerate a vault, receive a provider token, or save the entered value in
its own Keychain.

The packaged desktop creates one stable P-256 recipient key pair and keeps the
private JWK inside its operating-system-encrypted credential document. Only the
65-byte uncompressed public point is added to a camera QR. The phone validates
and pins that point with the connection; manual and older pairings remain fully
usable for chat but cannot submit a credential until they scan a fresh QR.

Credential submission is enabled only while the phone is using hosted HTTPS or
a Tailscale route. Local and Bonjour chat pairing still work as before, but
their cleartext HTTP transport would expose the reusable device token to anyone
who could observe that Wi-Fi network, so the app directs the user to finish the
credential request on the computer instead.

Each submission uses RFC 9180 base-mode HPKE with P-256/HKDF-SHA256/AES-GCM-256
and authenticates this exact newline-separated context:

```text
openmausbot-phone-credential-v1
<key id>
<authenticated companion device id>
<bot id>
<thread id>
<message id>
<credential target>
<one-time request key>
```

The companion replaces any caller-supplied device header with the identity of
the bearer token it authenticated. The harness accepts only an allowlisted
target on the exact pending card, opens the ciphertext through its private
Electron channel, and waits for the encrypted desktop store and live config to
commit before it marks the card complete. Replays are idempotent; moving a
ciphertext to another device, bot, task, card, target, or computer fails
authentication. The native field is cleared immediately after local
encryption. If the response is interrupted, the app retains only that exact
ciphertext in memory and reuses it for Retry, so HPKE randomness cannot turn a
network retry into a second credential write. Nothing is persisted on the
phone. Development servers deliberately have no recipient key and fail closed
instead of advertising an unusable secure-entry route.

The device-facing socket rejects browser `Origin` headers before reading a
token. Its route policy in `companion/src/routes.ts` is default-deny: a new
harness route remains unreachable until it is deliberately added.

Allowed in the first release:

- Read the fleet, rooms, instances, configuration status, and transcripts.
- Fetch settled screen images and opt into live screen frames.
- Request a fresh interactive cloud-desktop viewer only when the computer
  owner has enabled that capability for this specific paired phone.
- With the same capability, fetch a still of a bot's Local VM
  (`POST /api/bots/:id/local-computer/screenshot`). The app always passes the
  conversation's `threadId`, so the harness answers 409 for a conversation
  that is not on the Local VM. This reads a picture; it cannot start, stop,
  remove the VM. Like the desktop panel's preview, each capture
  counts as use of the VM, so an open computer view keeps it from being
  reclaimed as idle; leaving the view or backgrounding the app stops that.
- With the same capability, drive the Local VM: take the bot's computer under
  a device control lease (`POST /api/bots/:id/computer/control`), then
  `POST /api/bots/:id/local-computer/join?controlLeaseId=…`. The harness answers
  that only for a loopback caller, only for a conversation on the Local VM,
  and only to the lease that holds the computer. The sidecar rewrites the
  loopback noVNC address into its device-scoped relay path, then asks the
  harness every few seconds, while a viewer socket is open, whether that
  lease still holds (`action: "check"`, which also renews it) and closes the
  relay when it does not. The
  phone speaks RFB over the relay. Hand back closes the viewer and releases
  the lease, and so does backgrounding the app.
- A phone paired with the server directly (`seira serve` behind
  Tailscale Serve or a tunnel, no sidecar) drives the Local VM the same way,
  but the join answers it with the server's own authenticated desktop proxy
  (`/api/desktop-viewer/local/<target>/websockify`), bound to its control
  lease, and the VNC password; never the loopback address. The proxy re-checks
  the lease and the session every few seconds and closes the socket when
  either lapses; hand back closes it at once. Computer access is the pairing's
  scope: Full access (`seira pair`) may, chat-only (`--client`) is
  answered 403 and the app shows computer access as off.
- Phone control works in shared and per-bot Local VM modes. In shared mode
  the take holds the one shared desktop, so every bot working on it pauses
  until the hand-back. A phone's hold on a Local VM is released 60 seconds
  after its last sign of life: the take, the join, a `check`, or the server
  proxy's re-check. Pool mode is refused on both connection paths, since a
  take does not say which seat to hold. Stills remain available in every
  mode.
- Send messages, interrupt bots, answer approvals/questions, and mark chats
  read.
- Read what waits for the person, the same list as the desktop's Inbox (`GET /api/inbox`): each open question and
  approval with the conversation that asked, and the news. Read only. The count, the marks and the summary stay on the
  computer.
- List the questions and approvals already answered
  (`GET /api/needs-you/answered`): what was asked, the answer, who gave it and
  when it was asked, for the last 30 days, 20 unless `limit` says otherwise and
  50 at most. An approval names its tool, never the command or its input. A card
  of any other kind (a sign-in, a setting, a proposal, the use of your own
  computer) is left out.
- Read the Board. `cards` holds a routine run only when it failed or waits on the
  person. `runsNow` lists the runs that are going, `comingUp` the next three
  planned ones within 24 hours, and `comingUpMore` counts the rest. An older
  computer sends none of the three. With `GET /api/board?goals=1`, `cards` also
  holds one `goal` card for the hand-offs of one goal, with `children` (how many
  are done, of how many; one that was done more than seven days ago is not
  counted). Each part names that card in `parentCardId`: show it
  under the goal, not as a card of its own. A goal has no action of its own, so
  send `cardId` of a part to move it. Without `goals=1`, and from an older
  computer, each hand-off is a card and no card has a parent. The number on
  Needs you comes from `GET /api/needs-you`, not from the cards.
- Move a card on the Board by hand (`POST /api/board/move` with `cardId`,
  `column` and, for Done, a `reason`, which a todo does not keep). A card in
  Needs you goes to Done. A todo in To do starts now with `working`. A finished
  todo goes back to its bot's queue with `todo`: its result is cleared and its
  bot does the work again, so ask the person first. A repeating todo or a todo
  with no bot gets 409 for `working` and `todo`, and so does any other move;
  nothing changes. The rules on who may change a todo are those of the computer.
- Add a todo to the Board (`POST /api/todos` with
  `{"todos":[{"title":"…","note":"…","botId":"…"}]}`; `note` is optional). One
  request adds one todo. Its bot starts it when it is free, or waits for a
  person when the bot is set to manual, as with a todo from the computer. The answer holds the new todo in `todos`, and its card is
  `todo:<id>` on the Board. A request with any other field (a repeat, a start
  condition, a source message), without a bot or with more than one todo gets
  400 and adds nothing. A request that is sent again adds a second todo: when
  the answer is lost, read the Board before you send it again. A bot that the
  person cannot see gets 400, and a bot that they may only view gets 403. The
  list, a change, a delete, a start, a restore and the bot picker of todos stay
  closed to a phone that connects through the computer. A phone that is paired
  with a server directly reaches them by its scope. An older computer answers 404.
- Read the announcements (`GET /api/announcements`), the public cards that the
  desktop's Announcements page chooses from. `cards` lists every card that has
  not ended, and the phone decides which ones are for the person. Each has `id`,
  `kind`, `title`, `body`, `primary` and `ends`, and may have `label`, `image`,
  `secondary`, `starts` and `audience`; `announcements.md` describes them. A
  text is one string, or one per language with `en` among them. `updatedAt` says
  when the cards last changed. `disabled: true` comes in its place, with no
  cards, when the owner turned announcements off, and `branded: true`, with no
  cards, on a branded build. An answer with neither `disabled` nor
  `branded` comes from an older server, which cannot say whether its build is
  branded. Leave out a card whose
  `kind` or button action the app does not know, or whose `starts` is still
  ahead, and a card with an `audience` that the phone does not match or cannot
  read. The desktop also shows no `sponsor` card to a Team Cloud's members or
  under a policy that limits the AI providers, no card that opens `api_keys`,
  `ai_engines` or `new_bot` to a person who may not change those, and no card at
  all on a branded build: do the same, and leave such a card out when the phone
  cannot tell. Counting a card (`POST /api/announcements/events`) stays closed
  to a phone that connects through the computer. An older computer answers 404:
  show no Announcements page then.
- Read the spending totals of a period (`GET /api/usage`). `from` and `to` are
  days (`YYYY-MM-DD`, in UTC, at most a year apart); without them it is this
  month so far. `groupBy` is `bot` (the default) or `model`, and
  `splitBy=model` splits each bot by model. Any other grouping or split, which
  can name people, routines or chats, gets 403 through the computer. A phone
  uses `total` and `groups`, which are sorted with the highest cost first. Each
  has `label`, `turns`, `input`, `output`, `costUsd`, `estimatedUsd` (the part
  of `costUsd` that Seira worked out from list prices) and `unpriced` (turns
  without a price); `costUsd` is null when no turn has a price. `notBilled`
  (`usd` and `turns`) is the part of the cost that came from an AI signed in
  with a subscription, so nobody is billed for it. `budget` is null, or this
  month's budget for the whole computer (`month`, `monthlyUsd`, `spentUsd`,
  `percent`, `warn`, `exceeded`), whatever the period is. `caps` holds the
  usage caps for a phone with the admin scope. Single runs, the runs that need
  a look, the CSV export and every change of a cap stay closed to a phone that
  connects through the computer. An older computer answers 404.
- Read the space that the bots use (`GET /api/storage`, no query): `bots`, with
  the biggest first, each with `botId`, `name` and `totalBytes`, then
  `updaterBytes` (update downloads), `tmpBytes` (temporary files) and
  `measuredAt`. All sizes are in bytes. The computer measures when it is asked,
  which can take a while: load it apart from the rest of a page. Through the
  computer a request ends with 504 after 30 seconds, but the measurement goes
  on, and the same request joins it. Clearing history and freeing space stay on
  the computer. An older computer answers 404. A phone that is paired with a
  server directly needs the admin scope for this and for the spending totals;
  it gets 403 without it.
- Read the names in the Vault (`GET /api/vault`, no query). `logins` holds one
  entry per saved login: `site`, `hasTotp` (a 2FA key is saved), `source`
  (`card`, `settings`, `1password` or `bitwarden`) and `bots`. `secrets` holds
  `name` and `bots` of each saved secret. `bots` is `all`, or a list of bot ids;
  leave out an id that the phone does not know. `onePassword` and `bitwarden`
  hold only `connected`, and `bitwarden` is absent on a server that cannot link
  it. The answer never holds a password, a secret's value, a 2FA key, a
  username, an account or server address, an error text or an item id. Show a
  `source` that the phone does not know without a label, and keep nothing of the
  answer after the page closes. A phone that is paired with a server directly
  gets the same answer, and needs the admin scope: it gets 403 without it.
  Adding, changing and deleting stay on the computer. An older computer answers
  404. An older server that a phone is paired with directly answers with more
  fields: ignore them.
- Read the Trash (`GET /api/trash`, no query) and restore one conversation from
  it (`POST /api/bots/:id/tasks/:thread/restore`, or `/api/groups/…` for a
  group, no body). `threads` holds the conversations that the person may change,
  with the last deleted one first. A phone uses `kind` (`bot` or `room`),
  `ownerId` and `ownerName` (the bot or the group), `task.threadId`,
  `task.title` and `purgeAt`, the time in epoch milliseconds when the computer
  removes the conversation for good. A restore answers with the `task` and its
  `bot` or `group`. It gets 404 when the conversation is not in the Trash any
  more or the person cannot see it, 409 when its removal has started, and 403
  when it is another person's conversation: read the list again then. Restoring
  does not bring back what the delete ended, such as a share. Removing a
  conversation for good (`DELETE …/permanent`) cannot be undone and stays closed
  to a phone that connects through the computer. An older computer answers 404
  to the list: show no Trash then.
- Read the list of paired phones (`GET /api/companion/devices`, no query).
  `devices` holds one entry per phone: `name`, `pairedAt` and `lastSeenAt` in
  epoch milliseconds (`lastSeenAt` is saved at most once a minute), and `you`,
  true for the phone that asks. `ways` says which ways in are on: `wifi` (Same
  Wi-Fi) and `anywhere` (Seira Relay, or an HTTPS address of the computer). The
  answer never holds a device id, a token, a pairing code, a key, an address or
  a permission. The companion answers it itself, and each phone gets the whole
  list, because a phone that connects through the computer has the admin scope.
  A phone that is paired with a server directly gets the phones paired with that
  server, without `ways`; without the admin scope it gets only itself. A server
  counts each device that signed in with a pairing code outside a browser, unless
  the code was made for a computer, and a phone paired before servers marked
  phones gets 404 until it pairs again. Pairing,
  removing a phone and every permission stay on the computer. An older computer
  answers 403, and an older server 404, or 403 without the admin scope: show no
  list then.
- Read who can sign in (`GET /api/people/summary`, no query). `state` says
  whether there is a list: `listed` (this server keeps it), `managedElsewhere`
  (an organization's Admin keeps it, and `people` holds who signed in here), or,
  with an empty `people`, `notShared` (a computer that is not shared, or whose
  sharing is not running now), `myCloud` (a personal Cloud, which only its owner
  uses) and `teamCloud` (a Team Cloud, whose people are managed elsewhere). Show
  no list for a `state` that the phone does not know. `people` holds one entry
  per person: `entry` (an address, or an `@domain` entry that lets in everyone
  there), `role` (`admin` or `member`), `lastSeenAt` in epoch milliseconds or
  `null`, `devices` (how many are signed in now), and `via`, the `@domain` entry
  that let in a person whom the list does not name. `places` holds `used` and
  `limit`, which is `null` for no limit; it is absent where no plan applies. The
  answer never holds a session id, a device name, a cost, Premium key data, an
  invite link or who is trusted with full access. It needs the admin scope: a
  phone that is paired with a server directly gets 403 without it, from an older
  server too. Inviting, removing and every other change to people stay on the
  computer. To an admin's phone, an older computer or server answers 404: show
  no list then. Keep nothing of the answer after the page closes.
- Change a bot's backup models and prompt cache (`PATCH /api/bots/:id/model`).
  `fallback` is the whole list in order, up to five `{"instanceId","model"}`
  entries; `[]` clears it, and an entry that repeats is saved once.
  `cacheKeepWarm` is `true`, `false`, or `null` to follow the setting for all
  bots. Send either field alone, both, or with the model fields; without them
  the model stays as it is, and no thread needs to be chosen. The answer holds
  the `bot`. An engine that the computer does not have gets 400, and then
  nothing of the request is saved. A phone that is paired with a server directly
  needs the admin scope for this whole request, as before. On a server that runs
  without the desktop app, a phone that connects through the companion cannot
  prove which device it is, so adding a backup model gets 409 while any bot
  works: try again when every bot is idle. An older computer answers 400
  (`unsupported model field:` and the first field it does not know): say then
  that the computer needs an update. `PATCH /api/bots/:id` still refuses both
  fields from a phone.
- Pause or resume one department (`POST /api/sidebar-sections/paused` with
  `{"name":"…","paused":true}`), and read what is paused
  (`GET /api/sidebar-sections/paused`): `departments`, `bots`, `heldBots` and
  `all`. Pausing stops the work that runs, and resuming does not bring it back,
  so ask the person before a pause. `mayStillRun` above 0 means that some work
  could not be stopped; the same request tries again. A bot can stay in
  `heldBots` after its department is resumed, because it was paused by itself or
  every bot is. A department with a bot or group that the person cannot see is
  left out and answers 404, and an archived bot counts as one. After an error or a timeout, read the state again.
  An older computer answers 404 to both. `/api/paused`, which also pauses one
  bot or every bot, stays closed to a phone that connects through the computer.
- Create a basic bot.
- Duplicate a bot (`POST /api/bots/:id/duplicate`). The body carries only a
  retry key. The harness reads the source, keeps its limits on the copy (what it
  may use, its approval level, who sees it, its usage cap) and leaves behind
  what a person granted to the source alone. It refuses a paused bot and a
  person's own Seira. The same key returns the same
  copy, also after a restart. A computer that offers it says `botDuplicate` in
  the first frame of the event stream.
- List the workflows, open one, read its runs and one run in full, and run a
  failed step again, which reuses the event of a run that a webhook or an app
  started. A new run starts from a routine that holds the workflow
  (`POST /api/routines/:id/run`); a phone may create, edit and switch such a
  routine.
- Change the words of a workflow step that exists (`PATCH
  /api/workflows/:id/words`): the instruction of a `bot` step, the question of a
  `check` step, and the text of a `post` step. See
  [Change the words of a workflow step](#change-the-words-of-a-workflow-step).
  The workflow's other changes, its switch, proposals and deletion stay on the
  computer.
- Submit a supported pending credential card as an RFC 9180 HPKE envelope
  bound to the authenticated device, bot, task, message, request, and target.
  Only the paired packaged desktop's embedded server and Electron private
  process channel receive the private key or plaintext; the sidecar, hosted
  relay, chat transcript, and SQLite store see ciphertext or status only.

The write surface uses purpose-built `read` and `always-allow` endpoints. The
general room `PATCH` endpoint is not reachable through the sidecar.
An always-allow request succeeds only when its server-issued key is still on a
pending approval for that bot, so possession of a device token is not enough
to invent a broad execution grant.

Intentionally refused:

- Reading credentials, arbitrary credential targets, and general provider
  configuration. The only credential write is the exact pending-card envelope
  above, and it feeds the existing desktop OS-encrypted save path.
- Pairing, device revocation, or companion lifecycle control. The list of
  paired phones is to read only.
- Every change to who can sign in. The list of people is to read only.
- Local VM lifecycle, webhooks, connector service setup and removal, changes to
  a workflow other than the words of its steps, team import/export, and internal peer-agent routes.
- Cloud computer provisioning, sleep, and shell execution.
  The phone receives stills and the fresh `join` viewer URL, never the provider
  key.
- New harness routes that have not been reviewed for device access.

## Stream and state model

`CompanionCore` contains the wire models, client, raw-byte SSE parser, and pure
state fold. The SwiftUI target owns lifecycle and presentation only.

On connection, the server sends a `hello` frame containing a cursor and whether
the requested gap was replayed. The client:

1. resumes from its last `<streamId>:<seq>` cursor;
2. folds replayed and live frames when the gap is available;
3. hydrates the newest page of each visible conversation when it is not; and
4. paginates older transcript pages on demand.

Unknown message and frame kinds degrade safely instead of failing an entire
response, and one malformed fleet record does not hide every healthy chat.
Screen frames are off by default and enabled only while a computer view is
visible. Backgrounding keeps the stream for only the short grace period iOS
allows, then closes it; foregrounding reconnects from the saved cursor. A hello
cursor is committed only after a cold hydration succeeds; replayed streams
advance it one folded frame at a time, so a disconnect during recovery cannot
skip the remaining gap.

## Suggested replies

The last bot line of a finished turn may carry `suggestedReplies`: a list of at most 4 chips, each with a `title` (the
label, at most 40 characters) and a `prompt` (the text a tap puts in the composer, at most 500 characters). The field is
optional. A line without it, and a turn that failed, was cancelled or has no useful next step, gets no field; then the
client shows its own saved chips. A client that does not know the field ignores it.

The server fills the field. During a turn in a direct chat with a bot, the bot can call the `suggest_replies` tool with
up to 4 `title` and `prompt` pairs. The server cleans the list with `cleanSuggestedReplies`, drops, whole, any entry
that holds a secret, and holds the rest for the thread. When the turn ends well, the server puts the list on the last
bot text line of that turn only. It sends no list when the turn failed or was stopped, or when the turn is internal, a
routine run, or work that another bot assigned. A new turn forgets an unused list.

The text is written by a model, so every side runs `cleanSuggestedReplies`
(`packages/phone-protocol/src/suggested-replies.ts`) before a chip exists. It replaces control characters, trims
whitespace and drops, whole and never cut, an entry with an empty or over-limit part, or with one of these in the title
or the prompt:

- A link: a scheme with `://`, `www.`, or `javascript:`, `data:`, `vbscript:`, `mailto:`, `tel:`, `sms:`, `file:` or
  `blob:`.
- A bare web address with no scheme and no `www.`: `name.tld` for one of the listed top-level domains (`BARE_ADDRESS_TLDS`
  in the module: com, net, org, io, dev, app, ai, co, xyz, info, biz, gov, edu, uk, us, de, fr, jp, cn, ru, tv, id, me,
  link, site, online, top, store, tech, cloud, page), an email address on one of them, `localhost`, or an IPv4 address.
  A word such as `README.md` or `Node.js` is kept, and so is a domain that is not in the list.
- A slash command: text that starts with `/` and a character.
- Shell syntax: a backtick, `$(`, `${`, `&&`, `||`, `|`, a leading `$ `, `>>`, or `>` or `<` before a path.
- A command line: text whose first word is one of `SHELL_WORDS` in the module (sudo, rm, curl, git, npm and the like).
- An action payload: text that starts with `{` or `[`, or has a `"action"`, `"tool"`, `"command"`, `"cmd"` or `"url"` key.

This filter is best effort, not a security boundary. It reads only the first word of a command line, so a command later
in a sentence is not caught, and it knows only the listed domains. The boundary is the client rule: a tap puts the exact
text in the composer and nothing else. It never sends on receipt or on render, and it never reaches a command, a tool, a
link or an approval handler: the person reads the text and sends it through the normal message path.

## Tasks I could help with

A bot line can carry a card of tasks that the bot offers to do. The card has two fields.

- `taskSuggestions` is on the bot line. It holds an optional `intro` (at most 200 characters) and `suggestions`: at most 5
  entries. Each entry has an `id` (`s1` to `s5`, stable inside the card), a `title` (at most 80 characters), an optional
  `description` (at most 240 characters), an `icon` and a `state`. A changed entry also carries `changedAt` (an ISO time),
  and a started entry can carry `startedMessageId`. The `text` of the line lists the same tasks, for a client that does not
  draw the card.
- `fromTaskSuggestion` is on the person's line that Start sent. It holds `{ messageId, suggestionId }`: the card line and
  the entry it came from.

The `state` of an entry is `open`, `hidden` or `started`. A `started` entry is final. A client draws the icon `idea` for
an icon name that it does not know. A client does not draw a `hidden` entry.

The bot fills the card with the `suggest_tasks` tool. The server accepts one card for each turn, and only for a turn that a
person started in a direct chat with a bot. It does not accept a card in a room.

A client answers with `POST /api/bots/:botId/task-suggestions` and this body:

```json
{ "threadId": "…", "messageId": "…", "suggestionId": "s1", "action": "start" }
```

`action` is `start`, `hide` or `show`. `show` is Undo after `hide`.

| Status | Body | Meaning |
|--------|------|---------|
| 200 | `{ ok, message }` | The action applied. `message` is the new card line. Start adds `sent`, the person's line, when the server stored it at once. |
| 400 | `{ error }` | A field is missing or `action` is not known. |
| 403 | `{ error }` | The caller may not write in this chat. |
| 404 | `{ error }` | The bot, the chat, the message or the suggestion is unknown. |
| 409 | `{ error, message }` | The action does not apply, for example Start on a started entry. `message` is the current card line. While a Start on the same card is on its way, the body is `{ error }` only. |

The state lives on the card line. Every client gets a change as a `message.patch` frame for the card line, so a second
phone and the desktop show the same card. Start also sends the person's line as a normal `message` frame. If the bot is
busy, the person's line waits in the queue, and the entry has no `startedMessageId`.

The fixture `server/testing/fixtures/task-suggestions.json` holds one capture of the card, each answer and the frames.
`server/testing/fixtures/task-suggestions.test.ts` checks its shape, so a new suggestion field is a deliberate change.
To update the fixtures of the phone apps, capture into an empty folder. Then copy only the changed keys into
`ios/Tests/CompanionCoreTests/Fixtures/` of `seira-bot/seira-mobile`:

```bash
node scripts/capture-companion-fixtures.mjs --out <empty folder>
```

The command also writes `task-suggestions.json`.

The workflow answers need scripted bot replies, so they have their own run:

```bash
node scripts/capture-companion-fixtures.mjs --workflows-only --out <empty folder>
```

It writes the workflow list (empty and with one workflow), one workflow, a run with a failed step, the answers to "run
again", the run that then completes, the run history, and the answers to a change of a step's words. CI runs it in the job `phone fixtures` and keeps the files as
an artifact (`docs/ci.md`).

## Change the words of a workflow step

`PATCH /api/workflows/:id/words` changes texts of a workflow and nothing else. Its body is `WorkflowWordsInput` from
`phone-protocol`:

```json
{ "updatedAt": 1700000000000, "steps": [{ "id": "write", "text": "Write them up in five lines." }] }
```

- `updatedAt` is the one of the workflow that the person read.
- `steps` has 1 to 50 entries, one for each changed step. `text` is the new `instruction` of a `bot` step, `question` of
  a `check` step, or `text` of a `post` step. The first two cannot be empty. An instruction and a post text have 20,000
  characters at most, a question 2,000.
- The host takes everything else from the saved workflow. It refuses a body with any other field.
- As with a save on the computer, a bot's change to this workflow that still waits for review can no longer be accepted
  afterwards. A phone cannot read such a change.

| Status | Body | Meaning |
|---|---|---|
| 200 | `{ workflow }` | The saved workflow, with its new `updatedAt`. Runs that already started keep the old words. |
| 400 | `{ error, code, stepId?, problems }` | Nothing changed. `workflow_shape`: another field, a bad body, or a step of another kind. `workflow_unknown_step`, `workflow_duplicate_id`, `workflow_text_too_long`, `workflow_instruction_missing` and `workflow_question_missing` name the step. The checks of the whole workflow also apply, so a step whose bot is gone (`workflow_bot_missing`) must be repaired on the computer first. |
| 403 | `{ error }` | The person may not change this workflow. The rules are those of a save on the desktop. |
| 404 | `{ error }` | The workflow is unknown, or the person cannot see it. |
| 409 | `{ error, code: "workflow_changed" }` | The workflow is newer than `updatedAt`. Read it again and keep the text that the person typed. A request that is sent again after a lost answer also gets this when the first one was saved. |

An older computer or server has no such route: a phone that connects through the computer gets 404 with
`no route: PATCH /api/workflows/<id>/words`, and a phone that is paired with a server directly gets 403 or 404. Tell the
person to update the computer. The fixture `workflow-words.json` holds the request, a saved answer, a stale one and a
refused one.

## Phone apps as bot tools

The phone registers the apps it allows with `PUT /api/phones/self`. Behind the sidecar it is identified by the companion header; on a Cloud home it uses its own session. It long-polls `GET /api/phones/self/jobs` (20 s), leases a job with `POST /api/phones/self/jobs/:id/lease`, and answers with `POST /api/phones/self/jobs/:id/result`, sending `{ ok: true, result }` or `{ ok: false, error, code }`. Results over 256 KB are refused as `too_large`. The SSE frame `{ kind: "device.job", phone, id }` tells an open app to poll now.

Bots see these apps as `PHONE_*` tools through the `device` MCP kind. Reads run silently and writes show up as activity rows. A send opens a sheet on the phone and goes only when the person taps Send there; Seira adds no card of its own. A turn that came from the phone does phone things on the phone; a turn at the computer works the usual way and changes the phone only when the person names it. Only the owner's phone is reachable, so team Clouds never expose it. The contract fixture `server/testing/fixtures/phone-jobs.json` is what the phone apps copy into their own test fixtures.

## Bug report drafts

When a bot or the app offers a bug report, the phone may show the draft and let the person send it or close it. Three
routes are open to a paired phone:

- `GET /api/bug-reports/drafts/:id` reads the draft. The answer is the `BugDraftView` from `phone-protocol`: the title,
  the text, the diagnostics and what the report includes.
- `POST /api/bug-reports/drafts/:id/send` sends the draft once and answers the new view. The body is
  `{ "digest": "<64 lowercase hex characters>" }`: the `digest` of the view the phone showed. The server sends only
  the text that has this digest. A request with no digest, a wrong digest or an old digest sends nothing and answers
  409 `{ "error": "This report changed. Check it again before you send it.", "changed": true, "draft": <BugDraftView> }`.
  Show the `draft` from the answer, with its new `digest`, and send again only when the person taps Send on that text.
  A client that never sends a digest cannot send a report until it is updated.
- `POST /api/bug-reports/drafts/:id/dismiss` closes the draft. It answers 204 with no body.

The optional `reader` field in `GET /api/config` is the reaction key for the current client. It has the same value
as `BugOffer.for` for that person's offers. `"user"` is a valid key on a single-person workspace; it is not an
admin or owner claim. Do not use a cached key after a session or workspace change. If the field is absent, unknown,
or does not match the offer, do not show or act on the draft. Older servers and ambiguous readers can omit the field.
The field is read-only metadata, not permission to read or send a draft; the existing draft routes still check access.

The phone uses the same server code as the desktop app. There is no second send path. The rules:

- Show the full report text and diagnostics without truncation before you enable Send.
- Send only when the person taps the Send button in the app. Do not send from a push action, deep link, widget or retry on app start.
- Do not put draft text or diagnostics in push notifications.
- Open `formUrl` only after the person taps the link, and only if it starts with `https://github.com/seira-bot/seira/`.
- The send route sends the payload that the view shows, and only when the request carries the `digest` of that exact text.
- A draft belongs to one person. An unknown id, a conversation the person cannot see, and the draft of another person all
  give the same 404 `{ "error": "That report is gone." }`.
- An id has 8 to 64 characters from `A-Z`, `a-z`, `0-9`, `_` and `-`. Other ids get no route.
- A second send, or two sends at the same time, share one result. A draft that has already gone returns its view.
- The phone cannot make a draft (`POST /api/bug-reports/drafts`) and cannot read the report service status
  (`GET /api/bug-reports/status`). Both stay closed, because the first takes free error text from the client.

## A bot's MCP servers

The bot panel's Apps page reads `GET /api/bots/:id/mcp-servers`. It answers `{ servers: [{ name, enabled, on, offFor? }] }`
for every bot's servers and the bot's own, in the order MCP server settings list them. `enabled` is the switch in
those settings. `on` is the bot's switch: the server is enabled and in the bot's `mcpServers` list (no list means
every enabled server). `offFor: true` means the server doesn't start for this bot. A bot that doesn't exist is a 404.
Like the bot's overview it needs the admin scope, so a Team Cloud member's session is refused whichever bot it names.
`GET /api/mcp/servers` stays closed to phones, since it carries each server's command, arguments and address.

## Source layout

```text
companion/
  src/routes.ts       device-facing allowlist
  src/devices.ts      pairing and token registry
  src/proxy.ts        HTTP/SSE forwarding and scrubbing
  src/origin.ts       private per-launch hosted origin listener
  src/control.ts      loopback-only control plane
  src/mdns.ts         Bonjour advertisement
```

## Verification contract

The merge gate for this feature is:

```sh
pnpm typecheck
pnpm test
pnpm build:companion
pnpm check:electron
```

The simulator validates compilation, launch, layout, manual address parsing,
and failure states. Bonjour, Local Network permission, Tailscale routing,
Keychain behavior across a reboot, and approval delivery still require a real
iPhone pass.

## Follow-on releases

Keep the foundational merge separate from capabilities that widen security or
distribution scope:

1. **Foundation:** sidecar, desktop controls, Swift core/app, pairing, chat,
   approvals, reconnect, simulator and contract CI.
2. **Desktop conversation parity:** task create/switch/rename/delete, SQLite
   search with exact-message landing, transcript export/share, reactions, and
   edit/version controls. Archived or hidden chat management remains desktop-only.
3. **Notifications:** native permission, live/replayed alerts, time-sensitive
   approvals, badges, and a brief background grace period are in the app.
   Closed-app delivery still requires project-owned APNs credentials and a
   hosted relay; Tailscale cannot wake a terminated iOS process.
4. **Distribution:** signing, bundle ownership, privacy declarations,
   TestFlight, and App Store review material. Swift tests and an unsigned
   simulator build already run in the repository CI.
5. **Optional expansion:** voice/call mode or Local VM/host-computer
   interaction. Each requires its own threat-model review.

# Linked servers

A link joins your Seira server to a Seira server of another owner, so that a bot on one side can hand work to a bot on
the other side and get the result back. Each side chooses which of its own bots the other side may see, and caps the
approval level that the other side's work runs at.

Only an admin manages links, in Settings → People, under **Linked servers** and **Linked agents**. The routes on this
page do the same, with the same sign-in as the rest of the API (`Authorization: Bearer $TOKEN`, a session with admin access). A request without admin access gets 403.

## What you need

- **The side that makes the invite** needs a secure public address: an `https://` custom domain saved in
  [Settings](self-hosting.md#connect-a-custom-domain-in-settings), or `SEIRA_PUBLIC_URL` set to an `https://` address.
  Without one, a new invite is refused with "Another Seira cannot reach this one. Give it a secure public address
  first." A server with no public address can make the invite [through Seira Relay](#link-two-servers-through-seira-relay)
  instead.
- **The side that uses the invite** only calls out, so it needs no public address. It must be able to reach the other
  server's address over https.
- Seira dials another server only at an `https://` address that is not a local or private address, never through a
  redirect, and checks the address again at every connect.

## Make a link

In Settings → People → Linked servers on the first server, select **Make an invite** and copy the invite. When the
server can use Seira Relay, the page first asks how the other server reaches this one: keep **Public address**, or choose
[**Seira Relay**](#link-two-servers-through-seira-relay). The page shows the invite only until you select **Done** or leave. On the second server, select **Use an invite**, paste it and select **Link
server**. The routes do the same:

1. **On the first server, make an invite.**

   ```sh
   curl -X POST -H "Authorization: Bearer $TOKEN" https://seira.example.com/api/linked-servers/invites
   ```

   The answer holds `invite` (a text that starts with `seira-link:`) and `expiresAt`. An invite works once, for 15
   minutes. Only its hash is kept on the server. Send the invite text to the admin of the other server over a channel
   you trust.

2. **On the second server, use the invite.**

   ```sh
   curl -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
     -d '{"invite":"seira-link:..."}' https://other.example.com/api/linked-servers/join
   ```

   The answer holds the new link as `server`. Both servers now list each other by the name each one gives itself. The
   server that used the invite keeps the link's credential in that link's own folder, mode 600. The first server keeps
   only its hash. That credential reaches the link's own exchange and file paths and nothing else.

A wrong or used invite code counts as a failed try of its sender, the same as a wrong sign-in code. Too many tries get
"Too many tries. Wait a minute and try again."

## Link two servers through Seira Relay

When neither server has a public address, for example when both are behind a home router, the link can go through Seira
Relay. Both servers only call out, on port 443. The relay passes on sealed bytes that it cannot open.

- **The server that makes the invite** must run the relay connection: `seira login --relay` once, then
  `seira serve --relay`. This needs an account service, set with `SEIRA_CONTROL_PLANE_URL`, whose tokens the relay
  accepts: the relay operator adds its public key to the relay. It also needs a machine that holds no tunnel address. See [Phones through Seira Relay](phone-relay-server.md), which uses the same
  connection.
- **The server that uses the invite** needs no account and no setting. It uses the invite as any other.

In Settings → People → Linked servers, select **Make an invite**, choose **Seira Relay** and select **Make an invite**
again. The page offers the choice only when the server's relay connection is ready. The route does the same:

```sh
curl -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"relay":true}' http://127.0.0.1:8799/api/linked-servers/invites
```

Seira Relay is off for an invite unless you ask for it. A link keeps the way that its invite gave it: a link over
`https://` never moves to the relay, and a link through the relay never moves to `https://`.

**What protects the link.** The two servers encrypt everything between them. The invite holds the public key of the
server that made it, so the other server knows that it talks to the right one. The code of an open invite opens a
session that can only accept the invite. After that, only the link's own credential opens a session, and that session
reaches only the link's exchange and file paths.

**What the relay operator can see.** The relay sees which server connects and how many links it has, the IP address of
each side, and when and how much each side sends. It never sees names, hand-offs, files, the invite or the link's
credential.

The relay software keeps IP addresses in memory only. Its log has a line for each connection: a short hash that stands
for the server that made the invite, the time, the duration, the size and how it closed. An error line of the web server
in front of it can have an IP address. The [relay deploy files](../relay/deploy/README.md) set the machine to keep log
lines for at most 14 days. These are rules that the operator follows. The encryption does not enforce them, so an
operator could record more, for longer. If you do not accept this, give one server a public address and link over
`https://`.

**Limits.** Besides [the limits of every link](#limits):

- At most 8 links through the relay on the server that made the invites. A new invite past that gets "This Seira already
  carries as many links through Seira Relay as it can. Remove one first, or use a public address." The answer is the same when
  the server's phones leave no room on the relay.
- One open invite through the relay at a time. Another one gets "An invite through Seira Relay is still open. Use it, or
  wait until it expires."
- A link's credential changes on its own, as below, for one link at a time.
- Five wrong codes or credentials in 5 minutes lock that invite or link out of the relay for 5 minutes.

**A new credential.** The server that made the invite gives each link through the relay a new credential every 90 days.
It sends it inside the encrypted connection, and nobody has to do anything. Hand-offs that run go on. To replace it now:

```sh
curl -X POST -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8799/api/linked-servers/<link id>/token
```

The change starts when the other server is connected and the relay has room for one more value. Until then the old
credential stays valid. The old one stops when the other server has used the new one, and at the latest 10 minutes after
the change began. If the other server did not get or could not save the new one in that time, for example because its
connection broke at that moment, its link stays `offline`: remove the link and make it again. An older version of Seira
keeps its credential until it is updated.

A copy of the old credential, for example in a backup, stops working after the change. But whoever uses a copy while the
credential changes can get the new one in place of the other server. So if someone else may have the credential, do not
replace it: [remove the link](#remove-a-link) and make it again. A link that goes `offline` on the other server right
after a change and stays so can be a sign of this.

**Another account or relay.** When the server that made the invite moves to another account or another relay address, it
tells the other server so inside the encrypted connection. A server that is not connected at that moment, or runs an older
version of Seira, does not hear it, and its link must be made again if the old address no longer works. The relay itself cannot move a link.

**When the relay or the other server cannot be reached,** the link shows `offline`, and work for the other server waits.
Work that the other server has not taken after 24 hours fails with "The other side could not be reached in time." and
is not sent later. The relay cannot tell a server that a link has ended: only the other server can, inside the
encrypted connection. A link that has not connected for 30 days ends on the server that made the invite, and you must
make it again. A relay that blocks a link for that long causes this too.

## See your links

```sh
curl -H "Authorization: Bearer $TOKEN" https://seira.example.com/api/linked-servers
```

`servers` lists each link with:

| Field | Meaning |
|---|---|
| `id` | The link's id, 16 hex characters. The other routes take it. |
| `name` | The name the other server gives itself. |
| `role` | `inviter`: this server made the invite. `joiner`: this server used the other server's invite. |
| `state` | `online`, `offline`, or `ended`: the other server ended the link, so it carries nothing until you remove it. |
| `exposed` | The ids of this server's bots that the other server can see and hand work to. |
| `cap` | The highest approval level that the other server's work runs at here. |
| `route` | `relay`: the link goes through Seira Relay. Not there for a link over `https://`. |
| `bots` | The other server's bots that this server can hand work to, each by its address here (`link-<8 hex>-<bot id>`). |

`relay` beside `servers` is `true` when this server can make an invite through Seira Relay now.

## Choose what the other server sees

A new link exposes no bot, on either side. Each admin chooses the bots of their own server: in Settings → People →
Linked servers, select **Edit** in the link's row, tick the bots and select **Save changes**. Or use the route:

```sh
curl -X PATCH -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"exposed":["<bot id>"]}' https://seira.example.com/api/linked-servers/<link id>
```

`exposed` replaces the whole list. An id that is not a bot of this server gets "One of those bots is not here." The
other server sees each exposed bot as its id, name, title and description, and nothing else. A change shows on the
other server at once, with no restart.

## Cap the approval level

The same form sets the cap, as **Approval limit**, and so does the same route:

```sh
curl -X PATCH -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"cap":"edits"}' https://seira.example.com/api/linked-servers/<link id>
```

| `cap` | Approval level |
|---|---|
| `ask` (the default) | Ask every time |
| `edits` | Edit files freely |
| `auto` | Ask when it matters |

Work from the other server runs at the bot's own [approval level](approval-levels.md), but never above the cap. A bot
on Full access or Custom runs that work at the cap. When the work of several links meets in one thread, the lowest cap
applies. An approval card for that work shows on the server where the work runs, not on the server that asked.

## How the work runs

- A bot hands work to a bot of the other server with `coordinate_bots`, by the address that `bots` lists. The result
  comes back to the thread that asked.
- Work from the other server always runs as **outside work**: it is never a person's request on this server, and no
  quote or person's name from the other server is kept. Work this server sends carries no quote, no person's name and no
  thread id of this server.
- Work that a linked server started cannot go on to a third server: "Work from another Seira cannot go on to a third
  one."
- A work thread that the other server started says "from" and that server's name in the thread list. The name is saved when
  the thread opens, so it stays after the other server changes its name or the link ends.
- Names and text from the other server lose their invisible and control characters before this server takes them.

## Limits

Each link has its own limits, so one busy link cannot slow the others:

- At most 20 links on one server (links to A2A agents count too). A new invite or join past that gets "This Seira
  already has as many links as it can keep. Remove one first."
- At most 8 open hand-offs from a link, and at most 30 new ones a minute. More get "The other side is busy now, so try
  again later."
- The server that made the invite answers at most 120 exchanges and 10 new sessions a minute from the other server. The
  other server waits between exchanges, so it stays well below that.
- Each side reads at most about 6 MB a minute from a link and sends at most about 3 MB a minute of work to it. Files
  waiting for a link stay within a fixed room.

## The record

Each change and each crossing writes a row to the server's [admin activity](self-hosting.md#admin-activity) record,
with the category `linked-server`: an invite made (`linked-server.invite`), an invite used here (`linked-server.join`)
or accepted by the other side (`linked-server.accept`), a change of `exposed` or `cap` with the values before and after
(`linked-server.update`), a removal (`linked-server.remove`), a connection through Seira Relay that this server ended to
make room (`linked-server.relay-evict`), a new credential that an admin asked for (`linked-server.renew`) and one that
replaced the old one (`linked-server.renewed`, with `used`: whether it was used before the old one stopped), and each hand-off that crosses (`linked-server.handoff`)
or is refused (`linked-server.refused`). A row names who acted (an admin, or the other server by its name) and which
hand-off, never its words. A hand-off row holds the two bots by id and by name.

Read them in **Settings → Data → Activity**. Each hand-off row shows the other server or A2A agent, the bot that asked,
the bot that was asked, the time, and the result: Started, Done, Failed or Refused. A hand-off has one row when it
starts and one when its result comes. To see the rows of one link, choose it under **Linked server or agent**. A removed
link stays in that list while its rows are in the chosen dates. Only an admin can read these rows. On a Team Cloud, a bot
that belongs to another person shows as "Private bot".

Over the API, `peer` takes the link's id, and the answer's `peers` lists each link that has rows in the dates:

```sh
curl -H "Authorization: Bearer $TOKEN" "https://seira.example.com/api/admin-activity?what=linked-server&peer=<link id>"
```

## Remove a link

In Settings → People → Linked servers, select **Remove** in the link's row, then **Remove server**. Or use the route:

```sh
curl -X DELETE -H "Authorization: Bearer $TOKEN" https://seira.example.com/api/linked-servers/<link id>
```

Removing a link ends it on both sides. All work that the other server started here stops, also what bots here took on
from that work. The link's credential stops working at once, and the link's folder is deleted. The other server shows
the link as `ended`, or `offline` until it learns of the end. Over Seira Relay it stays `offline` when it was not
connected at that moment. Its admin removes it there too. To link again, make a new invite.

## Links to A2A agents

The same routes also link this server to an agent that is not a Seira but speaks the
[A2A protocol](https://a2a-protocol.org) 1.0 over JSON-RPC. One link can go both ways: the agent calls the bots this
server exposes to it, this server's bots hand work to the agent, or both. Such a link counts with the links above,
toward the 20, in the rule against a third server and in the caps. The rules of a link to another Seira apply to it:
the exposed list, the approval cap, the limits and the record.

### Add a link to an A2A agent

In Settings → People → Linked agents, select **Add an agent**. A new agent can call no bot. For an agent that calls
this server, select **Bots** in its row, tick the bots that it may call, and select **Save bots**. The routes below do
the same.

```sh
curl -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"name":"Research agent","inbound":true,"exposed":["<bot id>"],"cap":"ask"}' \
  https://seira.example.com/api/linked-servers/a2a
```

| Field | Meaning |
|---|---|
| `name` | The name this server gives the agent. Bots here see it as the name of the one who asks. |
| `inbound` | `true`: the agent may call this server. This needs a secure public address, as an invite does. |
| `url` | Optional. The agent's address, for this server to call it: the address of its agent card (a `.json` address), or a base address, under which this server reads `/.well-known/agent-card.json`. |
| `token` | Optional, with `url` only. The token this server sends to the agent's address. |
| `exposed`, `cap` | The bots the agent may call, and the approval cap of its work, as for a link to another Seira. A new link exposes no bot. |

A link needs `url`, `"inbound": true`, or both. With `"inbound": true`, the answer holds `token`, the token the agent
uses to call this server, and `urls`, the address of each exposed bot's agent card. The token is shown only once: only
its hash is kept. Give it to the agent's owner over a channel you trust. `POST /api/linked-servers/<link id>/token`
makes a new token, and the old one stops at once.

`GET /api/linked-servers` lists the link with `kind: "a2a"`. `inbound.urls` holds the card addresses, `outbound.url`
the agent's address, and `problem` says why this server cannot call the agent now.

### What the agent can reach

- **Only the exposed bots.** Each exposed bot is its own A2A agent, with its card at
  `/api/a2a/<bot id>/.well-known/agent-card.json` and its JSON-RPC address at `/api/a2a/<bot id>`. A bot that is not on
  the exposed list, or is hidden, gets "There is no such agent here." The root card,
  `/.well-known/agent-card.json`, always gets that answer: this server is not one agent.
- **The card** holds the bot's name and description (or its title), and nothing else about this server.
- **Every request carries the token**, as `Authorization: Bearer <token>`. A wrong token gets 401 and counts as a
  failed try of its sender, the same as a wrong sign-in code. The token reaches the A2A addresses and nothing else.
- **Three methods:** `SendMessage`, `GetTask` and `CancelTask`. There is no streaming, no push notification and no
  extended card: those methods, and `ListTasks`, get an A2A "not supported" error.
- **Text only.** A message with a file or data part gets the A2A "content type not supported" error. A request body
  is at most 64 KB.
- **A2A version 1.** An `A2A-Version` header must name version 1, or be left out.

`SendMessage` starts the work and waits up to 55 seconds for it to end. With `"returnImmediately": true` it answers at
once. A task that has not ended is `TASK_STATE_SUBMITTED` or `TASK_STATE_WORKING`: ask again with `GetTask`. Sending the
same `messageId` again returns the same task, and starts no new work. A `contextId` keeps the work of one context in one
thread of the bot, with at most 50 contexts for each agent. A message to a task that exists is not taken: send a new
message with the same `contextId`.

A task ends as one of these:

| State | Meaning |
|---|---|
| `TASK_STATE_COMPLETED` | The result is the task's one artifact, as text. |
| `TASK_STATE_FAILED` | The work failed here. The agent reads only "The work could not be done on the other side.", never an error of this server. |
| `TASK_STATE_REJECTED` | This server did not take the work, for example "The other side is busy now, so try again later." |
| `TASK_STATE_CANCELED` | The work stopped, after `CancelTask` or here. |

The work runs as **outside work**, as work from another Seira does: never as a person's request on this server, and
never on to a third server.

### An approval prompt stays on this side

Work from the agent runs at the bot's own approval level, but never above the link's cap. When that work needs an
approval, the approval card shows on this server, and a person here answers it. The agent cannot answer it: this
server never sends the agent `TASK_STATE_INPUT_REQUIRED` or `TASK_STATE_AUTH_REQUIRED`. While the card waits, the task
stays `TASK_STATE_WORKING`.

### Hand work to the agent

With `url`, this server reads the agent's card and uses its JSON-RPC interface of version 1. The agent shows in the
link's `bots` as one teammate, with the name and description of its card. A bot hands it work with `coordinate_bots`, by
the address that `bots` lists, and the result comes back to the thread that asked.

- This server asks for the result again and again for up to 6 hours, and then stops the work there.
- When the agent asks for more input, the bot gets the question, with "The A2A agent asks for more input. Hand it
  your answer in the same thread." Its answer in the same thread goes to the same task.
- When the agent needs a sign-in on its side, the work fails with "The A2A agent needs a sign-in on its side before it
  can do this."
- At most 8 hand-offs to one agent are open at one time, and at most 30 are sent in a minute.
- This server calls the agent only at an `https://` address that is not a local or private address, never through a
  redirect, as for a linked server.

### Limits of an A2A agent

Besides the limits of every link (above):

- At most 600 requests a minute from one agent, of every kind. More get 429 with "Too many requests. Try again
  later." and a `Retry-After` header.
- At most 8 of its requests held open at one time. One more answers at once with the task as it is.
- At most 8 open hand-offs from one agent, and at most 30 new ones a minute. More end as `TASK_STATE_REJECTED`.

### The record of an A2A agent

The link writes to the same [record](#the-record), with the category `linked-server`: a link added
(`linked-server.a2a-add`), a change (`linked-server.update`), a new token (`linked-server.token-rotate`), a removal
(`linked-server.remove`), and each hand-off that crosses (`linked-server.handoff`) or is refused
(`linked-server.refused`). No row holds a token, its hash or the agent's address.

### Change or remove the link

| Action | Route |
|---|---|
| Add a link to an A2A agent | `POST /api/linked-servers/a2a` with `name`, `inbound`, and optionally `url`, `token`, `exposed` and `cap` |
| Give the agent a new token to call this server; the old one stops at once | `POST /api/linked-servers/<link id>/token` |
| Change its name, address, token, exposed bots or cap, or stop its calls in (`"inbound": false`) | `PATCH /api/linked-servers/<link id>` |
| Remove it | `DELETE /api/linked-servers/<link id>` |

In Settings → People → Linked agents, select **Edit** in the agent's row to change its name, its address, the token
this server sends, or the approval limit, or to turn its calls in off. Leave the token empty to keep the saved one.
The saved token goes only to the site it was typed for: when the address moves to another site or is removed, the
saved token is removed too, so type it again. To turn calls in on again, select **New token**.

A change of the exposed bots or the cap applies at once. Stopping its calls in, or removing the link, refuses the
token at once and stops the work the agent started here.

## All admin routes

| Action | Route |
|---|---|
| List the links | `GET /api/linked-servers` |
| Make an invite | `POST /api/linked-servers/invites`, with `{"relay": true}` for a link through Seira Relay |
| Use another server's invite | `POST /api/linked-servers/join` with `{"invite": "..."}` |
| Choose the exposed bots, set the cap | `PATCH /api/linked-servers/<link id>` with `exposed`, `cap` or both |
| Remove a link | `DELETE /api/linked-servers/<link id>` |
| Add a link to an A2A agent | `POST /api/linked-servers/a2a` |
| A new token for an A2A agent, or a new credential for a link through Seira Relay that you invited | `POST /api/linked-servers/<link id>/token` |

The other server's own requests (`/api/linked-servers/accept`, `/api/linked-servers/sync` and
`/api/linked-servers/file`) come before sign-in and take only the link's credential. An A2A agent's requests (`/api/a2a/...`)
come before sign-in and take only its token. They are not admin routes.

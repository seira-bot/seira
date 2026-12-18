# Linked servers

A link joins your Seira server to a Seira server of another owner, so that a bot on one side can hand work to a bot on
the other side and get the result back. Each side chooses which of its own bots the other side may see, and caps the
approval level that the other side's work runs at.

Only an admin manages links. There is no Settings page for links yet: an admin uses the routes on this page, with the
same sign-in as the rest of the API (`Authorization: Bearer $TOKEN`, a session with admin access). A request without
admin access gets 403.

## What you need

- **The side that makes the invite** needs a secure public address: an `https://` custom domain saved in
  [Settings](self-hosting.md#connect-a-custom-domain-in-settings), or `SEIRA_PUBLIC_URL` set to an `https://` address.
  Without one, a new invite is refused with "Another Seira cannot reach this one. Give it a secure public address
  first."
- **The side that uses the invite** only calls out, so it needs no public address. It must be able to reach the other
  server's address over https.
- Seira dials another server only at an `https://` address that is not a local or private address, never through a
  redirect, and checks the address again at every connect.

## Make a link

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
| `bots` | The other server's bots that this server can hand work to, each by its address here (`link-<8 hex>-<bot id>`). |

## Choose what the other server sees

A new link exposes no bot, on either side. Each admin chooses the bots of their own server:

```sh
curl -X PATCH -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"exposed":["<bot id>"]}' https://seira.example.com/api/linked-servers/<link id>
```

`exposed` replaces the whole list. An id that is not a bot of this server gets "One of those bots is not here." The
other server sees each exposed bot as its id, name, title and description, and nothing else. A change shows on the
other server at once, with no restart.

## Cap the approval level

The same route sets the cap:

```sh
curl -X PATCH -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"cap":"edits"}' https://seira.example.com/api/linked-servers/<link id>
```

| `cap` | Approval level |
|---|---|
| `ask` (the default) | Ask for approval |
| `edits` | Auto-accept edits |
| `auto` | Approve for me |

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
(`linked-server.update`), a removal (`linked-server.remove`), and each hand-off that crosses (`linked-server.handoff`)
or is refused (`linked-server.refused`). A row names who acted (an admin, or the other server by its name) and which
hand-off, never its words. Read them in **Settings → Data → Activity**, or over the API:

```sh
curl -H "Authorization: Bearer $TOKEN" "https://seira.example.com/api/admin-activity?what=linked-server"
```

## Remove a link

```sh
curl -X DELETE -H "Authorization: Bearer $TOKEN" https://seira.example.com/api/linked-servers/<link id>
```

Removing a link ends it on both sides. All work that the other server started here stops, also what bots here took on
from that work. The link's credential stops working at once, and the link's folder is deleted. The other server shows
the link as `ended` (or `offline` until it learns of the end); its admin removes it there too. To link again, make a new
invite.

## Links to A2A agents

The same routes also link a bot of this server to an agent that speaks the A2A protocol. Such a link counts with the
links above, toward the 20, in the rule against a third server and in the caps.

| Action | Route |
|---|---|
| Add a link to an A2A agent | `POST /api/linked-servers/a2a` with `name`, `inbound` (whether the agent may call this server), and optionally `url` (the agent's address, for this server to call it), `token` (sent to that address), `exposed` and `cap` |
| Give the agent a new token to call this server; the old one stops at once | `POST /api/linked-servers/<link id>/token` |
| Change its name, address, token, exposed bots or cap, or stop its calls in (`"inbound": false`) | `PATCH /api/linked-servers/<link id>` |
| Remove it | `DELETE /api/linked-servers/<link id>` |

The token the agent uses to call this server is shown once, in the answer of the add or token route, with the address
of each exposed bot's agent card. Only its hash is kept.

## All admin routes

| Action | Route |
|---|---|
| List the links | `GET /api/linked-servers` |
| Make an invite | `POST /api/linked-servers/invites` |
| Use another server's invite | `POST /api/linked-servers/join` with `{"invite": "..."}` |
| Choose the exposed bots, set the cap | `PATCH /api/linked-servers/<link id>` with `exposed`, `cap` or both |
| Remove a link | `DELETE /api/linked-servers/<link id>` |
| Add a link to an A2A agent | `POST /api/linked-servers/a2a` |
| A new token for an A2A agent | `POST /api/linked-servers/<link id>/token` |

The other server's own requests (`/api/linked-servers/accept`, `/api/linked-servers/sync` and
`/api/linked-servers/file`) come before sign-in and take only the link's credential. They are not admin routes.

# Issue 1500 — design

Linked servers, stage 3 (#399): two linked servers that both sit behind NAT. This note is for design and security
review. No code for this stage starts before that review passes.

Depends on stage 1 (#397, server part on `main`) and stage 2 (#398, server part on `main`, its Settings and guide
slices still open). Nothing here changes either stage. The guide for both is [`docs/linked-servers.md`](../linked-servers.md).

## Decision

Carry a link over **Seira Relay**, with the end-to-end stack that phones already use
([`companion/src/e2e/README.md`](../../companion/src/e2e/README.md), [`docs/phone-relay-server.md`](../phone-relay-server.md)).

- The server that makes the invite (the inviter) is the relay **host** and the Noise responder. It already is one when
  it runs `serve --relay` for phones.
- The server that uses the invite (the joiner) takes the place a phone takes: the Noise initiator. It needs no account
  and no relay token.
- Both sides only dial out, to the relay over WSS on 443. Neither side accepts a connection.
- Inside the encrypted session, each yamux stream carries plain HTTP/1.1 to the link paths that exist today:
  `POST /api/linked-servers/accept`, `POST /api/linked-servers/sync` and `GET|PUT /api/linked-servers/file`. The stage 1
  code above the transport (invite, credential, exposed bots, cap, admission limits, chain rule, text cleaning, file
  room, activity record) runs unchanged.
- The relay is one more way to reach a link. It is off unless the inviter's admin turns it on for that invite. A link
  over `https://` works as today.

## What exists today

| Part | Where | What it does |
|---|---|---|
| Link to another owner | `server/host/linked-servers*.ts`, `server/bot-link/` | The joiner holds a long poll open to the inviter's `sync` path and moves files on the `file` path. The inviter must have a public `https://` address. The joiner sends `Authorization: Bearer lsk_…`. TLS is the only protection of the bytes. |
| Seira Relay | `relay/` | Nodes `relay1.seira.bot` and `relay2.seira.bot`. They splice sealed bytes between a host and an initiator. They log only `hid8`, durations, byte counts and close codes (`relay/src/log.ts`). Caddy access logs are off (`relay/deploy/Caddyfile`). |
| Relay on a server | `server/phone-relay.ts` | `serve --relay`: the server keeps a control socket to the relay, answers the Noise handshake with its transport key, and hands each stream to its own request handler as a remote request. |
| Relay token | control plane | A token signed with Ed25519, valid for 12 hours, renewed every hour. The inviter needs an account service (`SEIRA_CONTROL_PLANE_URL`, `seira login --relay`). |

## Options

| Option | Who runs it | What the middle sees | Verdict |
|---|---|---|---|
| **A. Seira Relay with the phone stack** | The Seira relay operator. The inviter's owner signs in to an account service. | Host id, a hash per link, IP addresses, timing and sizes. No content. | **Chosen.** The code, the spec, the test vectors and a hostile-relay test already exist. One audited stack, not two. |
| B. The same relay, run by one of the owners | One of the two owners, from `relay/` | The same, but the operator is a party to the link. | Later. Today a relay host must match `relay[1-9][0-9]?.seira.bot` (`companion/src/e2e/descriptor.ts`) and tokens come from the control plane. Allowing another relay is a separate decision. |
| C. A mailbox relay that stores frames | The relay operator | The same metadata, plus how long each frame waits. Ciphertext at rest. | Rejected. It needs a new protocol, storage, retention and deletion on the relay, and new replay rules. A live splice needs none of that. |
| D. Direct NAT traversal (STUN, ICE, hole punching) | No one in the steady state. A rendezvous server and a TURN fallback are still needed. | Rendezvous: both IP addresses. TURN: as in A. | Rejected for now. Symmetric and carrier NAT need the fallback anyway, so it is A plus a second path to secure. |
| E. Overlay network (Tailscale node sharing, WireGuard, Headscale) | A third party, or the owners | The overlay's coordinator sees both machines. | Rejected as the product path. It works today with `--tailscale` when both owners agree, but it needs an account and a network shared across two owners. |
| F. A third Seira that both link to | A third owner | Everything, in plain text. | Rejected. The chain rule refuses work that goes on to a third server, and that server would read every hand-off. |

## Connections

| Who | Opens | When |
|---|---|---|
| Inviter | One control socket to a relay node (`/v1/host`), shared with its phones | While the relay is on |
| Inviter | One data socket (`/v1/host/data`) for each session the relay announces | When the relay says `open` |
| Joiner | One initiator socket to a relay node (the phone route, `/v1/phone`) | While the link is on and the joiner has work, or holds its long poll |
| Inviter | Token requests to the control plane | Every hour |

The joiner dials only the relay nodes that the invite names. Each node name must match the relay host rule and must
pass the public-address check of `linked-servers-egress.ts` (every answer of the name is public) at every connect, as
an `https://` peer does today.

## Enrollment

**The invite.** Invite version 2 adds the relay descriptor that a phone's QR carries: `e2e: {v: 1, k, h, r}`, where
`k` is the inviter's transport public key, `h` its relay host id and `r` its relay nodes. `origin` becomes optional: an
invite with no public address has only the relay route. An invite of version 1 keeps working, over `https://` only.

The admin still sends the invite over a channel they trust. The invite now also pins `k`. Someone who can change the
invite on its way could already point the joiner at another server today; with `k` they could do the same. Nothing gets
weaker.

**Derived values.** Each value has its own label, so a link value and a phone value can never be the same:

| Value | Formula |
|---|---|
| `psk` for an invite | `HMAC-SHA256(SHA256(code), "seira-link invite psk v1" ‖ keyId)` |
| `adm` for an invite | `HMAC-SHA256(SHA256(code), "seira-link invite admission v1" ‖ hostId)` |
| `psk` for a link | `HMAC-SHA256(SHA256(token), "seira-link psk v1" ‖ keyId)` |
| `adm` for a link | `HMAC-SHA256(SHA256(token), "seira-link admission v1" ‖ hostId)` |

The inviter stores only `SHA256(code)` and `SHA256(token)` today, and both formulas start from those, so it keeps
storing nothing more. The inviter gives the relay only `SHA256(adm)`, and
that is all the relay keeps. The joiner sends `adm` itself at each connect, as a phone does.

**Accepting.**

1. The inviter makes an invite. While it is live (15 minutes, once), it adds the invite's `SHA256(adm)` to its relay
   admission set.
2. The joiner opens a relay session with the invite's `psk` and `adm`. The handshake is `Noise_NKpsk0_P256_AESGCM_SHA256`
   with prologue `transport = 0x01`. The joiner proves that it holds the code. The inviter proves that it holds the
   private half of `k`.
3. Inside that session the joiner calls `POST /api/linked-servers/accept`, the same body as today. The answer holds the
   link's `lsk_` token, the same as today.
4. The inviter takes the invite out of the admission set and puts the link's `SHA256(adm)` in. The invite session is
   closed after the answer, or after 150 seconds without one.
5. From then on the joiner opens each session with the link's `psk` and `adm`.

**Mutual proof.** Each session proves both sides: the joiner by the `psk`, the inviter by `k`. The joiner still sends
the bearer token inside the session, so the stage 1 code checks it the same way.

**A session belongs to one link.** The `psk` that opened the session names one link (or one invite). Two new rules hold
inside it:

- A stream may reach only that link's paths: `sync` and `file`, or `accept` in an invite session. Any other path gets
  404. Before the first byte, a relayed request is a remote request with no peer address, as phones are today.
- The bearer token on a stream must be the token of the link that opened the session. Another link's token is refused
  and counts as a failed try of that session.

## Rotation

| What | How | Effect on the link |
|---|---|---|
| Relay token | Every hour from the control plane, as for phones | None. Open sessions survive. |
| Link token | The inviter makes a new token and sends it in the `sync` answer of a live session. The joiner stores it, then opens its next session with it. The inviter keeps the old `adm` in the set for at most 10 minutes or until the new one opens a session, whichever comes first. A restart of the inviter begins the 10 minutes again. The answer goes only to a joiner whose version reads it. Every 90 days, and on an admin's request. One link at a time, and only while the relay's admission set has room for one more value; see below. | None for the person. A joiner that is offline through the whole window must be linked again. |
| `h` and `r` (account change, new nodes) | The inviter sends its current `h` and `r` in the `sync` answer. The joiner keeps the last one that came inside a session. A joiner with no session when `h` changes does not hear of it. | None for a joiner with a session; another one must be linked again. A relay or a control plane cannot move a link, because these values never come from them. |
| Transport key `k` | Never replaced on its own: phones and links pinned it. A key that may have leaked means a new key, and every phone and relay link pairs or links again. | The link must be made again. |

A new credential goes to whoever holds a live session with the current one. It ends a copy that nobody uses during the
change. It does not end one that is in use: the link of a credential that someone else may have is removed.

**When the admission set is full.** The relay admits 32 values per host. The server fills them in this order: phones,
links and invites with a live session, then the other links and invites. A new or replaced value therefore never takes
the place of a value in use. The inviter replaces the token of one link at a time, because the old and the new value
are both in the set until the change is done. When the set has no room for one more value, the change does not start:
the old token stays valid, and the inviter tries again later. For the same reason, a new relay invite is refused when
the set has no room for it.

When phones need the room of a link that has a live session, the inviter ends that session itself. It writes the end to
the activity record (`linked-server.relay-evict`), as it does when a link opens more sessions than it may hold.

## Revocation

- **The inviter removes the link.** Everything stage 1 does today runs: its work stops, its credential hash is deleted,
  its folder is deleted. In addition, the inviter answers a request that is open with "ended", sends GoAway(3) inside each
  session of the link, and closes it. The link stays in the admission set for `ADMISSION_SETTLE_MS` more, so the relay
  does not close the session before the joiner reads this. Then the relay admits no new session. A joiner with no
  session at that time shows the link as `offline`. Frames that
  waited for the link go with the link.
- **The joiner removes the link.** It sends `bye` in a live session, as it does today, and deletes its token. If no
  session can open, the token is gone on its side anyway. The inviter shows the link as `offline` until its admin
  removes it, or until 30 days pass with no session, when the inviter ends it (the same rule as `LINK_EXPIRES_MS`).
- **What counts as "ended".** Only an answer inside the session (401 or 403 on `sync`, or GoAway(3)) ends a link on the joiner.
  A handshake that fails, a 4404 or any other close code from the relay is "offline" with backoff, because a relay can
  write any close code. This is the same rule phones follow for 4001.
- **A revoked peer gets nothing more.** It cannot complete a handshake (no `adm` in the set, no matching `psk`), and the
  inviter keeps no frame for it.

## What the relay can see, keep and log

| | The relay operator |
|---|---|
| Sees | The inviter's host id. One `SHA256(adm)` per link, which stays the same until the token is rotated, so it can count a host's links and tell that two sessions belong to the same link. The IP address of each side. When sessions open and close, and the bytes and timing in each direction. |
| Never sees | Frames, bot names, hand-off text, files, file names, server names, origins, invite codes, link tokens, `psk`. |
| Keeps | In memory only, while it runs: each host's control socket, its admission set, its live sessions. Nothing on disk. |
| Logs | `relay/src/log.ts`: `hid8`, durations, byte counts, close codes. No IP address, token or admission value has a field. Caddy writes no access log. |
| Retention | At most 14 days on a node that has the setting: [`relay/deploy/journald.conf`](../../relay/deploy/journald.conf), with the steps in [`relay/deploy/README.md`](../../relay/deploy/README.md). |

The control plane knows the inviter's installation and account, and how many relay tokens it took. It never learns
about the joiner.

**What the relay operator can learn** is a metadata graph: which host has how many links, from which IP addresses, and
how busy each one is. This design does not hide that. An owner who does not accept it uses `https://` with their own
domain, or option B when it exists.

## If the relay is compromised

It **cannot**:

- read or change a byte. AES-GCM with a counter per direction: a dropped, reordered or replayed record closes the
  session.
- pose as the inviter. It has no private half of `k`, and the joiner pinned `k` from the invite.
- pose as the joiner, or make a link. It keeps `SHA256(adm)` and sees `adm` when the joiner
  connects, but `adm` opens no handshake: `adm` and `psk` are separate HMAC outputs, and the
  invite code and token never reach it.
- send a session to the wrong server and have it work. A different host fails the handshake against the pinned `k`.
- move a link to another host id or relay. `h` and `r` come only from the invite or from inside a session.
- mint a relay token. The control plane holds the signing key.
- end a link. Only an answer inside the session ends it.

It **can**:

- drop, delay or close sessions, and write any close code: the link is offline while it does.
- replay a recorded first handshake message. The inviter answers it, but the relay cannot derive the keys, and the
  session closes at the 10 second handshake deadline. It costs one of the 16 handshakes at once.
- learn the metadata above.

A compromised control plane can sign a relay token for the inviter's host id and take its control socket (4409). The
sessions that reach it fail the handshake. That is denial of service, not access.

## Stage 1 and stage 2 rules over the relay

| Rule | Over the relay |
|---|---|
| Only an admin makes or removes a link | Unchanged. Turning the relay on for an invite is part of making the invite. |
| An invite works once, for 15 minutes; only its hash is kept | Unchanged. The invite's `adm` leaves the set when it is used or expires. |
| The credential reaches only the link's paths | Kept twice: the stream rule above, and the stage 1 check on the path. |
| The peer sees only exposed bots, as id, name, title, description | Unchanged: the same `hello` frame. |
| Work from the peer is outside work, at no more than the cap | Unchanged. |
| No work goes on to a third server | Unchanged. A relayed link counts toward `LINKS_MAX`, the chain rule and the caps. |
| Text from the peer loses invisible and control characters | Unchanged: the same `farFrame`. |
| `ADMIT` limits, the spool room, `GUEST_EXCHANGE_MAX` | Unchanged: the same exchange code serves each stream. |
| The activity record | Unchanged rows. `linked-server.invite` and `linked-server.join` add `route: "relay"`. |
| Dial only public `https://` addresses, never through a redirect | Relay node names: the relay host rule, then the public-address check at every connect. |
| A wrong credential counts as a failed try of its sender | A relayed request has no address, so the count is kept per relay session and per invite instead: 5 wrong tokens or codes in 5 minutes lock that invite, or that link's relay route, for 5 minutes. A failed handshake is not counted: neither the relay's `open` nor handshake message 1 says which link it was for, so counting it would let the relay lock out any link. It gives a guesser nothing, because a `psk` has 256 bits. |

## Replay, stale and misrouted hand-offs

| Layer | Protection |
|---|---|
| Record | Noise counters. A replayed, dropped or reordered record ends the session. |
| Session | The `conn` value of the handshake is echoed. The session belongs to one link by its `psk`; the bearer token must match it. |
| Frame | Unchanged from stage 1: frames are numbered and acknowledged (`seq`, `ack`); a hand-off and its result carry the assignment id, and each side acts on an id once; a result is kept 7 days, so a resent hand-off gets the same result. The receiver sets the peer's key, so a frame cannot claim another link's bots. |
| Misrouted | A session at the wrong host fails the handshake. A frame for a bot that is not exposed is refused, as today. |
| Stale | The relay can hold a record only while the session lives: yamux pings every 20 seconds and closes after 10 without an answer. A new rule bounds outages: a hand-off that has waited unsent in the sender's outbox for 24 hours fails on the sender's side with "The other side could not be reached in time." and is never sent. The sender decides, because the receiver cannot trust the other side's clock. "Unsent" means that the other side has not acknowledged it. The sender also sends a cancel for it, in case only the acknowledgment was lost. |

## Bounds

| What | Bound | Source |
|---|---|---|
| One encrypted record | 65,535 bytes | e2e spec |
| One exchange request or answer | 5.5 MB (`GUEST_EXCHANGE_MAX`) | stage 1 |
| One file | `FILE_MAX_BYTES` | stage 1 |
| Files waiting for a link | `SPOOL_ROOM` | stage 1 |
| Open hand-offs from a link, new ones a minute | 8, 30 | `ADMIT` |
| Frames waiting for the other side | 2,000 | `ADMIT.outbox` |
| Bytes read, bytes sent a minute | 6 MB, 3 MB | `ADMIT` |
| Exchanges, new sessions a minute | 120, 10 | `ADMIT` |
| Live relay sessions per link | 2 (a new one closes the oldest) | new |
| Relayed links per server | 8 | new: the relay admits 32 values per host, and phones use up to 22 |
| Invites with a relay route live at once | 1 | new |
| Joiner retry | 1 s, doubling to 60 s, ±20% jitter; at least 30 s after 4429; the wait the relay asks after 4503 | e2e spec |
| Handshake | 10 s | e2e spec |
| The whole answer to one exchange | 2 minutes | new |
| Hand-off waiting unsent | 24 hours | new |
| Relay per host | 1 control socket, 16 sessions shared with phones, 50 GB a day | relay |

Past the relayed-link bound, a new relay invite gets "This Seira already carries as many links through Seira Relay as
it can. Remove one first, or use a public address."

## Failure modes

| What fails | What happens |
|---|---|
| One relay node | The joiner tries the next node in `r`. The inviter moves as phones do today. |
| Every relay node | The link is `offline`. Hand-offs wait in the outbox and their nodes are held `away`. When a session opens, each side sends what the other has not acknowledged. |
| The control plane | The inviter's relay token ends after 12 hours and its control socket closes. Open sessions survive until they close. New sessions wait. |
| The relay restarts | It says `restarting`; both sides wait as it asks, then dial again. |
| The relay is full (4503) or limits (4429) | Both sides wait as the spec says. |
| A link's `adm` is no longer admitted (4404) | Offline for the joiner, not ended (see Revocation). |
| The inviter's account changes | A new host id. The joiner learns it inside the next session it gets. A joiner that cannot reach the old host id must be linked again. |
| The transport key file cannot be read | The relay turns off with a log line, as for phones. Relayed links are offline. A new key is never made in its place. |
| A file stops part way | The file is tried again, as today (`FILE_TRIES`, `FILE_IDLE_MS`). |
| One side restores a backup | The key and the link record come back from the data folder. Frames numbered after the backup are resent by the other side. |

## Tests

Each test uses synthetic peers: two isolated servers on loopback (`SEIRA_TEST_LINKED_LOOPBACK`) and the fake relay
(`companion/test/e2e/fake-relay.ts`), with the hostile relay of `malicious-relay.test.ts` where named.

| Area | Test |
|---|---|
| Peer isolation | Two joiners on one inviter. Joiner A sends B's token inside A's session: refused, counted. A stream to any other path: 404. Each joiner sees only its exposed bots. |
| Enrollment | Accept through the relay with an invite with no `origin`. A used or expired invite cannot open a session. Version 1 invites still link over `https://`. |
| Revocation | Removing on the inviter: GoAway, then 4404, then no frame. Removing on the joiner: `bye` stops the work on the inviter. A forged 4404 or 4001 from the hostile relay does not end the link. |
| Replay | The hostile relay replays, drops and reorders a record: the session closes and the link resumes. A replayed first handshake message gets no session. A resent hand-off id runs once. |
| Relay failure | Drop mid-exchange, delay past the ping deadline, node failover, `restarting`, 4503, 4429: work resumes, nothing runs twice. |
| Rotation | Token rotation with the joiner online, and with the joiner offline past the window. New `h` and `r` from inside a session. `h` and `r` from the relay are ignored. |
| Bounds | The ninth relayed link and the second live relay invite are refused with their text. A hand-off waits 24 hours (fake clock) and fails on the sender. |
| Logging | The relay log lines of a relayed link hold no token, admission value or IP address. |

## Slices

Each slice keeps `needs-security-review`.

1. Invite version 2, the joiner as initiator and the inviter as host for link sessions, the stream rule and the token
   binding. Size M.
2. Revocation, the admission set shared with phones, the relayed-link bounds and the stale bound. Size S.
3. Token rotation and `h`/`r` refresh inside the session. Size S.
4. The guide (`docs/linked-servers.md`) and the relay retention setting. Size S.

## Questions for the reviewer

- Is the Seira-run relay acceptable as the default for links between two owners, given the metadata it learns, or
  should links wait for option B?
- Is 8 relayed links per server enough, or should the relay admit more than 32 values per host? That is a relay change.
- Is 24 hours the right bound for an unsent hand-off?

# Issue #1330 — Design: pause the old server's routines, and what happens to secrets, on a move to a new server

Part of #396 (the requirement of 9 Dec 2026, points 3 and 4). This note changes no code. Moving secrets is a
security decision: no code for that part starts until the security review answers this note and the maintainer
decides. Paths are on `main` at `753466718`.

## Decision asked for

1. **Pausing.** The person confirms the move on the **old** server, signed in there as its owner. That one step
   switches every automation there off, keeps a list of what it switched off, and stops the old server the way a
   move to a server of the person's own already stops this computer. The new server keeps its routines off until
   then. Nothing is paused at export, at grant or at pull time.
2. **Secrets, default.** No secret moves. The checklist on the new server names each kind that needs doing, with
   counts. The old server's "Finish the move" page lists the names. It never shows a value.
3. **Secrets, if the maintainer wants them to move.** Only option S2 below: a separate bundle, sent once from server
   to server after an explicit confirmation on the old server. It is sealed to a key the new server made for this
   move, and covers only an allowlist of kinds. Never inside the backup archive.

## What the code does today

### Routines and other automations

- A restore installs every routine switched off, fails queued and running runs, switches webhooks, app automations
  and calendar calls off, and ends every wait (`server/workspace-backup.ts:747-786`; the warning text at
  `server/workspace-backup.ts:50`). So the **new** server never runs a routine until the person switches it on.
- Before that, `recordNeedsAction` counts what was on in the backup (`server/workspace-backup-needs-action.ts`,
  called at `server/workspace-backup.ts:747`). The counts are kinds and numbers only: `routines-on`, `webhooks-on`,
  `app-automations-on` (`shared/workspace-backup.ts:31`). That file says that secrets have no kind there, because
  they are not in a backup.
- Nothing pauses the **old** server. It keeps running every routine until someone switches them off by hand.
- Two mechanisms already exist and this design reuses them:
  - `switchAutomationsOff` (`server/move-freeze.ts:55-73`) switches off every routine, calendar call, webhook and
    app automation, and cancels every wait. It returns the keys it switched off.
  - The move freeze (`server/move-freeze.ts:75-150`, routes in `server/routes/move-freeze.ts`) writes `moved.json`.
    A frozen server runs no schedules, takes no turns, refuses every change except the move's own, and tells
    the person where the bots went. It can be lifted (`DELETE /api/move/freeze`, optionally with automations off).
    It is used today by the desktop's move to My Cloud and to a server of the person's own (`electron/own-home-main.mjs`,
    `docs/self-hosting.md` "Make the server your bots' home"). **But** its routes answer loopback only
    (`server/routes/move-freeze.ts:37,45`): the desktop's own local server. A VPS cannot be frozen by a remote
    owner session today.
- `server/routine-holds.ts` and `server/host/routine-holds-host.ts` hold routines for a cause (`plan_cancelled`,
  `no_engine`, `no_connections`) and turn them back on when the cause ends. A move is not such a cause: it has no
  automatic end. So this design does not add a hold cause.
- Pausing bots (`server/host/bot-holds.ts`, `docs/pausing-bots.md`) stops routine runs too, but it is a bot pause
  shown everywhere as "paused". It is the manual fallback, not the move's step.

### The old server's side of the move today

- `POST /api/workspace-backup/move-out` gives a new server one sign-in that reads one finished export
  (`server/workspace-backup-http.ts:255-273`, `server/workspace-backup-move-out.ts`). The sign-in is kept in memory
  only, never renews, and ends with the export, one hour at most (`server/sessions.ts:697-719`, `:353-354`).
- That sign-in carries `scopes: ["admin"]` (`server/sessions.ts:704`). Only `moveOutRefusal` and the handler's own
  id check keep it to the one download. **Any widening of what this sign-in may do is a widening of an admin
  sign-in.** This is why the pause in this design is not done with the grant.

### Secrets: where each one lives and what a backup does with it

The export writes only the portable part of `config.json` (`server/workspace-backup.ts:368-370`,
`PORTABLE_CONFIG_KEYS` in `server/workspace-backup-policy.ts:6-16`). It strips webhook secrets
(`server/workspace-backup.ts:373-376`) and leaves out every path in `excludedWorkspaceAuthPath`
(`server/workspace-backup-policy.ts:37-64`). The restore never installs the source's connection settings
(`server/workspace-backup.ts:726-730`) and gives each webhook a new secret (`:773-777`).

| Kind | Where it lives | In a backup today | Could move | Bound to the old machine | The checklist names |
|---|---|---|---|---|---|
| AI keys (OpenAI, Anthropic, OpenRouter, xAI, Groq, …) | `config.json` connection sections; `workspace-credentials.json` | No (not portable; file excluded) | Yes: a static key works anywhere. Both servers then hold it. | No | Each provider by name ("OpenRouter key") |
| AI engine sign-ins by account (Claude subscription, Codex with ChatGPT, other CLIs) | `providers/<instance>` (`server/claude-accounts.ts:86`), the CLI's own home (`$CODEX_HOME`), `engine-homes/` | No (excluded) | Not as a copy. A refresh token held by two machines: one of them gets signed out, and the vendor sees a new device. | Yes, in practice | Each engine by name, with "sign in again" (device code where the engine has one, `docs/self-hosting.md` Codex section) |
| MCP servers and their own sign-ins | Definitions in `config.json` `mcpServers`; tokens in `mcp-oauth.json` | No | A definition yes, if it does not need this machine (`runsHere`, `server/cloud-connections.ts`). A sign-in only as a move: the old side forgets its copy (`releaseConnection`, `server/cloud-connections.ts:244-253`). | A local program, path or private address is | Each server by name, and "runs on the old server" for those bound to it |
| Connected apps (Composio) | `config.json` `composio` (`server/config.ts:366`); `connected-apps-installation.json` on a Cloud | No | Own project: same key and user. Seira's service: a one-time code for the new installation (`server/composio-share.ts:87-91`), not a copy. | The installation is | "Connected apps", with the count of apps |
| Saved website logins, saved secrets, 1Password and Bitwarden connections | `logins.json.enc` sealed under `logins-key` (`server/vault-store.ts:1-21, 67-73`) | No (excluded, `workspace-backup-policy.ts:42`) | Yes: values are portable. Precedent: "Also use on My Cloud" sends one login or secret to the person's own Cloud (`server/login-handoff.ts`). | No (the seal key is per machine, the value is not) | Count of logins and secrets; names on the old server's page |
| Browser sign-ins (cookies, storage, e.g. WhatsApp Web) | `agent-browser-profiles/`, `vm-home/.browser-profiles`, restore files under `browser-engine-key` (`server/browser-sites.ts:1-3`, `server/browser-engine.ts:30`) | No (excluded; the restore keeps the destination's own, `server/workspace-backup.ts:732-745`) | Technically, but a cookie used from a new address looks like a stolen session to many sites, and a second linked WhatsApp Web session ends the first. | Yes | Each signed-in site by name, "sign in again" |
| WhatsApp agent keys and grants | `whatsapp-agents.json.enc`, `whatsapp-agent-key`, `whatsapp-agent-grants/` | No (excluded, `workspace-backup-policy.ts:42-45`) | No: grants stay with the destination so an old one is never brought back | Yes | "WhatsApp agent: link again" |
| Webhook secrets | `webhooks.json` sealed under `webhook-key` | Stripped on export; a new secret on restore | No: the address changes on a new server, so each caller is set up again anyway | Yes (address) | Each webhook by name, with "new address and secret" |
| Sign-ins to this server, passkeys, paired phones | `sessions.json`, passkeys bound to the server's address (`server/webauthn.ts`) | No (excluded) | No: a passkey is bound to the site address | Yes | "Sign in and pair phones again" |
| Domain, TLS, tunnel | `caddy/`, `tunnel-account.json` | No (excluded) | No | Yes | "Set the address" |
| A secret a person gave a bot's commands | `.seira-secrets/` in the bot's folder, for a day (`server/secret-folder.ts`) | No (excluded) | No: it lasts a day by design | Yes | Nothing (it would have ended) |
| Cloud home secrets, Team members' own connections | Launcher pipe (`server/cloud-secrets.ts`), `people-connections/` | No | No: they belong to the Cloud or to the member | Yes | Not on a self-hosted move |
| Mailboxes (email accounts with passwords) | `email.json.enc` sealed under `email-key` (`server/email/store.ts:1-13`) | Out of scope for this note. | — | — | — |

## Pausing the old server's routines

### Options

| | Option | Risk |
|---|---|---|
| P1 | Nothing new: the person switches routines off on the old server by hand, or uses Pause every bot. | Easy to forget. The same routine then runs on both servers: two posts, two emails, two payments. |
| P2 | **Confirm on the old server.** The new server's checklist links to the old server's "Finish the move" page. Signed in there as the owner, one button runs `switchAutomationsOff`, saves the keys it switched off, and freezes the server with `place` set to the new server's name. "Undo" lifts the freeze and switches on exactly the saved keys. | Small. It uses the owner's existing sign-in on the old server. It needs a new owner-only route, because the freeze routes answer loopback only. The person must be able to open the old server. |
| P3 | **Pause from the new server** with a second, narrow capability issued with the move-out grant: "read the counts" and "pause", nothing else, kept for some days. | A new bearer credential that must survive restarts (the move-out grant deliberately does not, `server/sessions.ts:353`). If it leaks, someone can stop the old server and read its counts. That is a denial of service, reversible, but on a server the person may still rely on. Needs its own expiry, revoke and review. |
| P4 | Pause automatically at export, grant or pull. | Breaks the requirement: the old server stays as it is until the person confirms the new one works. A failed pull would leave the person with nothing running. |
| P5 | Switch automations off on confirm, without the freeze. | Chats and manual runs still work on the old server, so a person can keep working in the wrong place. Bots there still answer, act and spend. |

### Recommendation: P2

- **Order.** Pause the old server first, then switch routines on at the new one. A run due in between is skipped,
  not run twice. The reverse order risks the same routine running on both servers. The new server's "Turn routines back on" step
  warns (slice 5, #1326) while it has no word that the old server is paused. The person can still go ahead.
- **What the old server does on confirm.** In one step under the server's lifecycle lock (as the freeze POST does,
  `server/routes/move-freeze.ts:54-63`): refuse while a bot is still working (the existing `busy()`), run
  `switchAutomationsOff`, write the keys to the freeze record, freeze with `place`. The new route is owner-only:
  an admin session of the server's one owner (`ownServerOwner`, `server/own-home.ts:27`). It is never a move-out sign-in,
  a script token, a bot, a webhook or a phone pairing. Note: `ownServerOwner` passes only the email and scopes to
  `ownServerSession`, not `token` (`server/own-home.ts:27-29`). A move-out sign-in has `scopes: ["admin"]`, no email
  and `token: true`, so the new route must refuse token and move-out sessions itself, with a test that fails
  without that refusal. On a server that other people sign in to, `oneOwner` is false. There the step falls back to
  an admin, and the review decides whether that is allowed.
- **Undo.** Lifting the freeze switches back on only the keys it saved, so a routine the person had off stays off.
  Today the freeze's DELETE can only lift with everything off. Undo adds a second form.
- **The new server.** No change: it already restores everything off. Slice 5 can read the old server's counts
  while the move-out grant is still valid (the hour after export). That widens `moveOutRefusal` by one GET route,
  and is reviewed in #1326, not here.
- **Why not P3 now.** One click from the new server is nicer, but it adds a long-lived credential to the old server,
  only to save opening one page. If the maintainer wants it later, it should be a capability of its own, never
  scopes added to the move-out admin session.

## Secrets

### Threat model

What is at stake: every key, sign-in and saved password the old server holds. Someone who gets them can act as
the person at each provider and site, often for longer than the move lasts.

Who might get them, and what must hold:

1. **Someone on the network between the servers.** HTTPS only to public hosts (#1324 address rules), and the bundle
   is sealed end to end, so a TLS proxy in between, or one that logs bodies, sees nothing useful.
2. **The wrong new server.** A mistyped address, a taken-over DNS name, or someone who got the move-out token.
   The move-out token alone must never be enough to get secrets. The old server must show who it sends to (the new
   server's name and a short fingerprint of its move key). The person confirms there, on the old server.
3. **A leaked move-out token.** Today it reads one encrypted archive, which still needs the backup password
   (`server/workspace-backup.ts:184-191`). Adding secrets to what that token reaches would make the token much more
   valuable. So secrets never travel under it.
4. **A bot or a prompt injection on either server.** Starting the move, confirming it or reading the bundle must be
   owner actions in the app, never an agent tool, a bot API call or a webhook. Values never appear in a route
   answer, a log, an event or a chat (the rule of `server/login-handoff.ts:1-4` and `server/cloud-connections.ts:1-5`).
5. **The file at rest.** A backup archive goes to laptops, downloads and other disks, and lives for a long time (the
   2 GB pulled by hand in #396). A live credential in it would outlive the move. Secrets are never put in the archive.
6. **Replay and rollback.** An old bundle installed later can bring back a revoked key or grant (the reason
   `whatsapp-agent-grants/` and `team-policy.json` stay with the destination). The bundle is single use, bound to one
   export id and one new-server key, and expires in minutes.
7. **Two holders of one refresh token.** Copying a sign-in that refreshes itself makes the two servers sign each other
   out, or trips the provider's checks. Such sign-ins move and the old side forgets them, as `releaseConnection`
   does for the move to My Cloud. Engine CLI sign-ins by account do not move at all.
8. **The old server is already compromised.** Then it has every secret anyway. Moving changes nothing; this design
   does not try to protect against it.

### Options

| | Option | Risk |
|---|---|---|
| S0 | **Nothing moves (today).** The checklist names each kind, with a count. The old server's page names each item. | No new attack surface. The person signs in again for each one, which is what the user wants to avoid. |
| S1 | Secrets in the backup archive, as an opt-in part, under the backup password. | Live credentials in a file that is downloaded, uploaded, copied and kept. The password strength is unknown. An old archive brings old credentials back. **Not recommended.** |
| S2 | **A separate sealed bundle, server to server.** The new server makes a key pair for this move and sends the public key with its pull. On the old server, the owner sees the destination name and the key's fingerprint, chooses kinds from the allowlist, and confirms. The old server seals the values to that key and serves them once, to the same pull, within minutes. The new server installs each value under its own seal (vault key, config) and keeps nothing else. Sign-ins that refresh themselves move and are then forgotten on the old side. | A new route that sends credentials over the network, and a new confirmation the person must read with care. Mistakes here leak every credential at once. It needs its own review, tests that fail without each refusal, and a two-server fixture with synthetic secrets only. |
| S3 | The desktop app carries them, as for My Cloud (`electron/cloud-send.mjs`, `server/login-handoff.ts`). | Works today only where the old server is the desktop's own local server. A plain Node server has no private port to hand values over (`server/login-handoff.ts:2-3`). For VPS to VPS it would need such a channel anyway, plus the laptop as an extra hop that holds the values. |
| S4 | Copy the data folder (`rsync`). | Already rejected in #396: it carries everything the backup leaves out on purpose, and skips the version and path checks. |

### Recommendation

- **Ship S0 now**, with slices 3 to 5. Add the secret kinds as counts to the needs-action list. They must come from the
  old server's own listing in the export manifest: counts only, no names, so the archive does not reveal which banks
  or sites the person uses. The names are shown on the old server's "Finish the move" page, behind the owner's sign-in.
- **If the maintainer decides secrets should move, only S2, and only for this allowlist:** AI keys, saved logins and
  saved secrets, the 1Password and Bitwarden connections, connected apps (own project: key and user; Seira's
  service: a share code, not the key), and MCP server sign-ins as a move with forgetting.
- **Never moved, in any option:** engine sign-ins by account, browser cookies and profiles (WhatsApp Web included),
  WhatsApp agent keys and grants, webhook secrets, sign-ins to the server, passkeys and paired phones, TLS and tunnel,
  bot secret files, Cloud home secrets, Team members' own connections. The checklist names each of these as
  "do again on the new server".

## Open questions for the security review and the maintainer

1. P2 needs an owner-only, non-loopback freeze route on a self-hosted server. Is `ownServerOwner` the right check,
   and should it also ask for a fresh sign-in (passkey or password) because it stops the server?
2. S0 or S2 for secrets. If S2: is the allowlist above right, and should the old server keep its copy of a static
   AI key after the move (today's My Cloud move keeps it) or forget it?
3. Should the needs-action list carry secret counts from the export manifest (counts only), or should the new server
   ask the old one during the grant hour?

## Not in this note

No product code, routes or tests change. The push flow from the old install is #1329. Export compression is #1328.
Address rules and the pull itself are #1324 and #1325.

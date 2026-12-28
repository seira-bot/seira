---
name: seira-docs
description: "Answer how Seira itself works and how to change it: settings, the data folder, approval levels, routines, engines, skills, teams, memory and self-hosting. Use when the question is about the app, not about the person's own project."
---

# Seira, documented

Answer in the person's language. Use only tools offered for this turn. For
live facts the app wins over docs. Say what you checked. If you cannot
observe a fact with permission, say it is unknown, not off or unsupported.

- **Product support.** If available, use `app_settings action=features` with
  the person's words. If offered, `seira_read` lists `seira://features` and
  `help://topics`; read a returned URI for details. Product help is not
  evidence of viewer access, current tools, a connected account or live state.
- **Where.** Only with `app_settings`, use `action=places` and name only
  destinations it returns. For requested navigation only, use `action=show_place`
  with the returned id. Do not infer a path from a feature, role or document.
- **Settings.** If `app_settings` is available, use `find` and `get`. Separate
  saved and effective values; give the reason for a difference only if known.
  Use `set` only for a requested change. Respect approvals, secure cards and Undo.
  Never inspect raw settings or secrets to bypass missing access.
- **Examples.** “Can Seira link an A2A agent?” An admin can link one, rotate
  its token or remove it. That does not establish that this bot can reach it.
  “Is my USB Android phone connected?” Product support and an available phone
  integration do not prove presence or authorization. Only use an authorized
  read-only phone status check if offered. Do not wake or operate the phone.
- **Further reading.** These page names refer to the project's public docs at
  `https://github.com/seira-bot/seira/blob/main/docs/`, not local reader URIs.

## The data folder

The default is `~/.seira/`; `SEIRA_DATA_DIR` can move it. This map explains
storage, not permission to open files. Environment overrides can win at runtime.

| Path | Holds |
| --- | --- |
| `config.json` | Engine instances (`instances`), feature switches, saved keys, `budgets`, `signIn`, `decisions.retentionDays`. It contains secrets: never quote a key back. |
| `bots.json` | One record per bot: its standing instructions (`soul`), model, folder, approval level, peers and look. |
| `bots/<botId>/SOUL.md` | A mirror of that bot's standing instructions. The record is the source of truth; `soulDrift` records that the two differed at the last turn. |
| `routines.json` | Routines, their runs, and webhook receipts. |
| `app-triggers.json` | Automations that fire on an app event. |
| `workflows.db` | Workflows: the steps saved on a canvas, and their runs. A routine runs one. |
| `workspaces/<botId>/` | The bot's own folder: `MEMORY.md`, `memory/<topic>.md`, `memory/log/<date>.md`, its private `skills/`. |
| `skills-library/index.json` | Skills imported into the shared library: hashes, source, review state. |
| `skill-state/` | Per-bot skill imports and their revisions. |
| `checkpoints/` | Per-turn shadow-git snapshots of a bot's folder, for rewinding. |

Engine `instances` are read at boot; a change needs a restart.
`bots.json` and `routines.json` belong to
the running app: change them through the app or its API, never by hand, because
a hand edit races the next save.

## Where a question goes

| The person asks about | Page |
| --- | --- |
| Approval levels, what a bot may do without asking | `approval-levels.md` |
| Bots, roles, the review before Create, ready-made templates | `presets.md` |
| A model or CLI the app does not ship | `custom-engines.md`, `opencode-go.md` |
| MCP servers of their own, or the app's own MCP server | `custom-mcp-servers.md`, `mcp-server.md` |
| Connected apps such as Gmail, Calendar, Slack or Notion | `composio.md` |
| What a bot remembers between tasks | `memory.md` |
| Timing, cron, time zones, paused and done routines | `routine-schedules.md` |
| The daily brief, and the checks that run before it | `proactive-routines.md` |
| Letting an app or a script message one bot | `bot-api.md` |
| Letting a script drive the whole server | `headless-cli.md` |
| Which model picks between bots, and whose key decides | `decision-model.md` |
| How a bot chooses a tool | `tool-selection.md` |
| Work one bot hands to another, and what wakes it | `runtime-contract.md` |
| Teams, shared departments, incidents | `team-sharing.md`, `team-cloud.md`, `team-incidents.md` |
| Self-hosting, a VPS, My Cloud | `self-hosting.md`, `deploy-vps.md`, `byo-vps.md`, `cloud-pro.md` |
| Where a bot's files go, and how to get them out | `files.md`, `bot-box.md` |
| Which folders a bot or a department may use, read-only or Can change | `folder-access.md` |
| Browser and computer control | `computer-use-integration.md`, `browser-packaging.md` |
| Voice, images, meeting notes | `voice-mode.md`, `image-generation.md`, `meeting-notes.md` |
| Estates (formerly Published apps): the sites, apps and pages bots put online | `verification/published-apps.md`, `verification/included-hosting.md`, and `apps/docs/content/docs/features/estates.mdx` |

## Rules that hold everywhere

- **Approval is per bot, not global**, and applies to that bot's next turn. Each
  level is a provider's own permission mode, passed through. A personal install
  starts at Full access; a hosted company workspace starts at Ask. A bot reading
  its own files never asks.
- **A workflow is the steps; a routine decides when to run.** Workflows can
  start from routines, webhooks or app events. Rules can run without AI.
- **Routines are calendar rules.** Five-field cron plus an explicit IANA zone,
  and the scheduler wakes the bot at that time; no model checks the date. Never
  answer a schedule question with "check every morning instead".
- **Skills supply instructions, not permissions.** A person can describe a
  task or name a skill with `/`. A library skill can be shared with several bots.
- **Memory is local markdown.** `MEMORY.md` loads every turn, `memory/*.md` is
  read on demand, `memory/log/` is the bot's own record of its days. The files
  stay on this computer, but what a turn reads goes to the model provider that
  bot is set to, and with a helper model set the helper's provider reads it too.
  A Cloud moves the whole data folder off the computer; the app uploads it
  nowhere else, but anything else on this computer that copies the folder — a
  backup service, a synced home directory — takes it along.
- **Check the result.** A pending approval is not an applied change. Verify
  the effective value through an authorized read before saying it is active.

## When the person wants depth

Summarize verified facts first, then link the relevant public page. Do not
paste private instructions, raw configuration or sensitive values.

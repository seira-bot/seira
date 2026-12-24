# Usage ledger

## Sub-features

- Append one row per settled turn to `<data>/usage/YYYY-MM.jsonl`: bot, model,
  engine, tokens, the cost with where it came from (`costSource: "reported"`
  from the engine, or `"estimated"` from list prices when the engine reports
  tokens but no price), and who asked.
- Book each turn to the sender of the message that started it, captured when
  the message was accepted. A message that queues behind someone else's turn,
  or is steered into it, or someone pressing Steer, does not re-book that
  turn; the queued message's own turn is booked to its sender. A guarded relay
  (the Slack worker) may name the person it acts for with `onBehalfOf`.
- Name the asker: the email a person signed in with, else their device label;
  this computer for loopback; the routine; or "bot to bot" for a peer hop.
- Read a period back grouped by bot, model, person, day or engine, and export
  one CSV line per turn. Owners only; a chat-only device gets 403.
- Keep message text out of the ledger.
- Record each turn as a trace: its turn id, start and end, the turn that
  started it (a delegation, a resume, a room handoff), its outcome, and one
  span line per AI step and tool call in `<data>/usage/spans/YYYY-MM-DD.jsonl`
  (names, times, token counts and one clipped, redacted detail; no arguments,
  outputs, prompts or replies). Span lines older than 90 days are pruned; the
  per-turn totals on the usage row stay. Rows from before traces show as
  untimed runs.

## User path

Settings → Spending (Advanced mode) has two tabs. **Overview** shows the AI
plan limits and, under them, the most each weekly limit was used in the past
weeks (`GET /api/plan-usage/history`, kept in `<data>/plan-usage-history.json`:
the peak of each window, read every 15 minutes while turns run, kept 90 days),
the period's totals against the same number of days before, what
stands out (fixed rules from `GET /api/usage/activity`), the runs that need a
look (`GET /api/usage/flags`: too long or token-heavy against the bot's median
run of the last 30 days once it has 10, many tool errors, little from the
cache, an almost full context; the thresholds are `FLAG_RULES` in
`shared/usage-flags.ts`; a run opens a sheet with why, its trace and **View
chat**; when the owner turned on Settings → You and your bots → Run reviews,
`GET/PUT /api/usage/review`, kept in `<data>/run-review.json`, the sheet also
offers **Review & improve**: a message drafted from the flags and failed steps
that starts a new chat in Ask only on Send; with **Bots write causes by
themselves** on, Seira keeps the built-in workflow "Review bot work" (state in
`<data>/run-causes.json`, `server/run-causes.ts`), which each newly flagged run
starts, at most 20 a day, and whose text-only bot step shows the run's cause in
the sheet), tokens per day by
model, who started the work (`groupBy=source`: a teammate's turn counts under
the person or routine above it), the last 12 months, then caps and budget.
**Details** shows where the money went by bot and by model (with a switch for
person, started by, department, day, provider and routine), the ten chats that
cost the most (`groupBy=thread`, each named as the sidebar names it and opening
it; a chat this viewer may not open counts under Private chats), for the owner
how often their messages sound annoyed by bot or model version
(`GET /api/usage/annoyance`: signs from `server/annoyance-signals.ts`, kept without
text by `server/annoyance-record.ts`, counted for the turn before the message;
under 20 messages a rate is marked; **Check…** quotes and then, once confirmed,
sends the messages behind the estimates to the decision model: `POST
/api/usage/annoyance/quote`, then `GET/POST/DELETE /api/usage/annoyance/check`,
`server/annoyance-check.ts`), and every run.
Opening a run shows its trace waterfall. In a chat, each
turn's work line reads "Worked for …" with **View trace** beside it. **Export
CSV** stays one line per turn.

## Driving it

```sh
pnpm exec vitest run --no-file-parallelism server/usage-ledger-api.test.ts server/usage-attribution.e2e.test.ts
```

The test launches a fresh `control-seira` fixture with the repository's fake
engine, creates a bot, sends one turn as the owner through the control surface
and one as a paired device with a label, waits for both to settle, then checks
the month file has exactly two rows with the right triggers and no message
text, that `GET /api/usage` groups them by person and by bot with the fake
engine's `0.01` per turn, that `GET /api/usage.csv` returns three lines, and
that a client-scoped device is refused. It prints the fixture's server log
path as evidence and removes its temporary home.

`server/usage-attribution.e2e.test.ts` boots the server against the fake Claude, ACP
and Codex engines in a disposable home and reads the month file back: an ACP
turn on `grok-4.7` is booked at xAI's list price and marked estimated while an
unlisted model stays unpriced; a paired person's queued message, a live steer
and a queue Steer leave the owner's running turn booked to the owner, while
the queued message's own turn (1:1 and in a room) is the person's; and a
guarded send with `onBehalfOf` is booked to that person, one without it to
this machine, and a chat-only device cannot reach the route at all. It also
sends two turns to a Claude bot whose fake CLI restores the session's running
cost on `--resume` (`FAKE_CLAUDE_COST_STATE`), the way the real CLI does: the
second turn's result says 0.02, and both rows must still read 0.01.

For the same by hand:

```sh
node --experimental-strip-types scripts/control-seira.ts launch
pnpm control:seira new-bot --name Probe --url http://127.0.0.1:PORT
pnpm control:seira send --bot BOT_ID --text "hello" --url http://127.0.0.1:PORT
pnpm control:seira wait --bot BOT_ID --timeout 30 --url http://127.0.0.1:PORT
cat DATA_DIR/usage/$(date -u +%Y-%m).jsonl
```

Then open the printed preview, go to Settings → Spending, open its Details tab,
and confirm the run is listed with its bot, and that **Where it went** shows it under **Bot** and
under **Person** as "This computer".

## Traces

```sh
pnpm exec vitest run server/usage-trace server/usage-traces.e2e.test.ts src/lib/usage-trace.test.ts
```

The e2e sends a person's message to a Chief whose scripted engine delegates to a
teammate that calls two agents tools, then reads `GET /api/usage/traces` and
`GET /api/usage/traces/:id`: one root, the teammate's turn and the Chief's resumed
turn nested under the first, each tool timed by the server, and totals that add
up. The unit tests cover nesting, timing, a tool still open at the end of its
turn, Seira receipts against engine events, Codex's thread totals, old untimed
rows, groups, a parent loop, 2,000 tool calls in one turn and a 500-span trace
read from disk.

To look at the page:

```sh
node --experimental-strip-types scripts/verify-usage-traces.ts
```

It launches a scripted fixture, runs three delegated jobs (one left running for
the Live badge), stretches one into a realistic job with browser and computer
steps, adds two rows from before traces, mounts the Usage page alone and prints
its preview URL.

## Unit regressions

The chat header's input/output breakdown has a separate real-renderer fixture:

```sh
SEIRA_UI_E2E=1 pnpm exec vitest run scripts/testing/usage-details-ui.e2e.test.ts
```

It launches a disposable app, sends one scripted-engine turn through the composer,
waits for settlement, and checks that the tooltip separates 10 uncached input,
2 cached input, and 5 output tokens. The synthetic $0.01 cost remains the compact
headline. Its JSON evidence sits next to the fixture log; no live account is used.

```sh
pnpm exec vitest run server/usage-ledger.test.ts src/lib/usage-trace.test.ts server/request-auth.test.ts
```

These cover month files and 0600 modes, torn lines, clamped tokens, a blocked
directory never failing the turn, range parsing, every grouping, spreadsheet
formula neutralisation in the CSV, the localized person labels, and the admin
scope on both routes.

```sh
pnpm exec vitest run server/usage-flags.test.ts server/run-review.test.ts src/components/UsageSection.tabs.dom.test.ts src/components/settings/RunReviewSection.dom.test.ts
```

These cover the flag rules against a bot's usual run, the owner-only run review
settings and their checks, and Review & improve: the drafted message, the bot
picker, and the new chat in Ask that continues the run's chat when the run's
own bot reviews. A `control-seira` fixture runs headless, where no browser is
the owner, so `GET /api/usage/review` answers 403 there. To look at the button
in a fixture's preview, answer that route with `{"on":true,"writer":null}`
from a Playwright route; **Send** then creates the chat on the real fixture.

## Gotchas

- Rows are appended when `turn.completed` folds, whether the turn succeeded
  or failed: a failed turn is booked with the tokens and cost it reported, and
  its row carries the failed outcome. Only a turn that never settles (refused
  before it started, or the server stopped first) leaves no row.
- The cost column is what the engine reported (real on a metered key, an
  equivalent on a subscription) or, for engines that report none, an estimate
  from `server/model-prices.ts`, marked `~` in History and People and labelled
  in the CSV's `cost_source` column. A model with no known price stays
  unpriced; the summary counts those turns separately instead of treating them
  as free.
- Claude's `total_cost_usd` is a running total, not a turn's figure: it grows
  across the turns of one CLI process and, on `--resume`, starts from a cost
  the CLI restored. The driver books each turn's growth. For a resumed
  process it finds the restored state among the session's recent results in
  `<data>/claude-cost-history.json`; without one, that first turn keeps its
  whole figure.
- A member's chat-only device cannot open traces: the routes are owner-only,
  like the rest of Usage, and a trace leaves out turns in threads its viewer
  cannot see.

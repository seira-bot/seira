# Pausing a bot, a department or every bot

**Pause bot** (a bot's menu in the sidebar, under More) and **Pause department** (a department's menu) stop
everything that bot or department is doing and keep it from starting anything new, until you choose **Resume**.
It is the one switch for "stop all effort for now", for example to save what is left of a plan's usage.

**Pause every bot** (any bot's menu, under More) does the same for all bots at once, the ones made later included,
until **Resume every bot**.

## What pausing does

Right away, for every bot it pauses:

- every conversation that is working stops, as Stop does, including the work it handed to other bots and its turn in a room;
- a routine run in progress is cancelled.

If some work can't be stopped, the pause stays, every other bot is still stopped, and the app says "Paused. Some work
may still be running." **Try again** tries once more to stop what still runs. The message goes away when the bot, the
department or every bot is resumed, here or in another window.

Until it is resumed, a paused bot takes no new work:

- a message to it is refused with a line saying it is paused and how to resume it;
- its routines and webhooks don't run: each run that comes due is let go quietly, with the same line in its run log,
  so nothing lands under To review; the routine's card says its bot is paused. A run started by hand fails with the line;
- another bot that tries to hand it work is told it is paused, and not to route around it;
- in a room it is skipped, and the room goes on with its other members;
- the bot API and the headless CLI get `409` with code `bot_held`.

Its conversations, memory, settings and routines are all kept: **Resume** picks up where it left off. A paused bot
shows **Paused** under its name in the sidebar.

A bot is paused by itself, or with its department. One paused with its department is resumed from the department's
menu. A department keeps its pause when it is renamed; a bot moved into a paused department is paused with it.
While every bot is paused, each one says so; resuming every bot leaves a bot or department that was paused by itself
paused.

## Who can pause

The owner of the server, or an admin on a Team Cloud. Each pause and resume is recorded in the admin activity log
(`bot.pause`, `bot.resume`, `department.pause`, `department.resume`, `all.pause`, `all.resume`).

This is separate from the Starter plan keeping only some bots awake: a bot can be paused for either reason, and is
resumed for each in its own place.

## API

- `GET /api/paused`: `{ bots, departments, heldBots }`, what is paused and every bot that is held because of it;
  `all: true` is there while every bot is paused.
- `POST /api/paused` with `{ "kind": "bot" | "department", "id": "<bot id or department name>", "paused": true | false }`:
  answers with the new state, `stopped`, how many conversations it stopped, and `mayStillRun`, how many bots may still
  be working because a stop failed. `0` does not prove that nothing runs: the number leaves out work handed to other
  bots, helper groups, and an engine that does not report a failed stop. Pausing again what is already paused tries
  again to stop the work that still runs, and to end a Codex process that outlived its turn: its bot counts until that
  process ends.
  Resuming stops nothing.
- `POST /api/paused` with `{ "kind": "all", "paused": true | false }` pauses or resumes every bot, with the same answer.
- `GET /api/sidebar-sections/paused`: `{ departments, bots, heldBots, all }`, the same state for a phone: only the bots
  that the caller sees, and `all` is always there.
- `POST /api/sidebar-sections/paused` with `{ "name": "<department name>", "paused": true | false }` pauses or resumes one
  department and nothing else. It answers with that state, `stopped` and `mayStillRun`. A paired phone reaches these two
  and not `/api/paused` through its computer. It must see every bot, manager and group of the department: if it does not,
  the department is left out of the `GET`, and the `POST` answers 404, as for a department that does not exist.
  An archived bot in the department counts as one that the phone does not see.

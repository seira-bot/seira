# Reviewed Chief team setup

Use an isolated fixture, never the live app or workspace. The deterministic
integration recipe starts its own temporary server and installs only the
repository's fake Claude and fake Codex engines:

```sh
pnpm exec vitest run server/team-setup.e2e.test.ts
pnpm exec vitest run server/bot-deletion-write-failure.e2e.test.ts
pnpm exec vitest run server/team-setup-requests.test.ts server/store.test.ts
pnpm exec vitest run server/index.test.ts -t 'delet|Full and Custom bots'
pnpm typecheck
pnpm lint
```

The integration test retains a `.team-setup.json` evidence file beside its
printed server log, then removes its fixture data. It uses a real active-turn
capability to call the internal tools, not the owner bot-settings API. Model
planning is simulated in this deterministic test; provider authentication and
real-world task quality are not proven by fake engines.

## Sample requests

With Clive elected Chief of Staff, ask:

> Set up Research with Mira, Engineering with Patch, and Growth with Quill.
> Give each a concise specialist role and standing instructions. Use suitable
> models from the connected engines, including different providers where
> available. Show me one combined setup review.

Clive discovers exact engines/models and authorized teams with
`list_team_setup`, then calls `propose_team_setup` once. A review combines all
fields for each bot. New teams must contain a created or moved specialist.
The card explicitly names the new teams and the authority Clive will receive
to coordinate and propose setup changes there. It cannot grant access to an
already-existing unauthorized team. Names are limited to 60 characters and a
Chief to 100 additional teams, matching persistence and owner settings.

After approval, try:

> Move Patch to Growth and change its default model to a suitable model from
> the other connected provider. Keep existing conversations and permissions.

Only the bot default changes, for new threads and group work. Existing
threads retain their models, approval levels and allowlists, including legacy
threads that previously inherited defaults. A provider incompatible with the
current permission level cancels the entire proposal; setup never silently
downgrades or elevates execution permissions. New specialists use Ask and
start with connected apps disabled. Existing peer allowlists remain in force.

Leadership setup accepts `fields.chiefOfStaff` for new or existing bots. Test promotion in an authorized team, explicit replacement in one batch, denial, a conflicting or newly elected Chief, peer restrictions and loss of scope while the card is open. A demotion removes additional managed-team grants; a promotion does not copy the requesting Chief's grants. Verify reload and a failed `bots.json` write leave roles, grants, and the receipt consistent. `list_team_setup` includes current Chief assignments.

For deletion, ask separately:

> Delete Patch. Show me the deletion confirmation first.

`propose_bot_deletion` produces a separate destructive review naming the exact
bot. Lifecycle guards reject active work. Before removing the bot, the server
discovers and deletes its exact managed VPS container, and per-bot Local
VM (including that VM's private workspace). A provider outage, unresolved ownership, unmanaged name collision, or
unconfirmed provider deletion keeps the bot so deletion can be retried. Bot
conversations, memory, instructions and skills are then removed; generated
project files remain. The Chief cannot delete itself.

To remove a department, ask:

> Remove the Temp department.

`propose_bot_deletion` with a department name produces a separate review. The server removes only an empty
department: a bot, an archived bot or a group chat in it refuses the request. The review pins the department's
shared instructions, folder settings, pause state and managers, so a change before confirmation cancels it and a
new review is needed. The removal and its result receipt use one `bots.json` write; a repeated confirmation returns
the saved result and removes nothing again. Run `pnpm exec vitest run server/team-department-removal.e2e.test.ts`.

## Who can create a department from chat

A department is created from chat only as a `newTeams` entry in a
`propose_team_setup` plan. Each new department needs at least one bot created or
moved into it in the same plan (`validate` in `server/team-setup-requests.ts`;
test "rejects unknown models, foreign teams, missing specialists and duplicate
names" in `server/team-setup-requests.test.ts`).

- **Owner.** The owner does not call the tools. The owner asks the Chief of Staff
  in the Chief's own conversation or in a group chat. In that conversation the
  plan applies at once at every approval level, with an Undo notice
  (`appliesNow` in `server/direct-apply.ts`; `server/direct-apply.test.ts`; "applies at
  Ask with no card, and Undo deletes the unused bot it created, once" in
  `server/team-setup-requests.test.ts`). When a card waits, only the desktop app,
  a paired device with the `admin` scope, or a local browser while every bot is
  idle can approve it (`ownerReview` in `server/routes/owner-review.ts`, used by
  `resolveAndSendTeamSetup` in `server/index.ts`).
- **Chief of Staff.** Only a bot with `chiefOfStaff` set can add a new
  department. The Chief then also manages it (`applyTeamSetup` in
  `server/store.ts`; test "gives a new department to a Chief in charge of every
  department once the write that made it is saved" in `server/store.test.ts`).
  A Chief cannot use a plan to get access to a department that already exists
  outside its scope (test "names the department and the setting that unlocks it
  when a bot is outside the Chief's departments" in
  `server/team-setup-requests.test.ts`).
- **The person's Seira when it is not the Chief of Staff.** It gets the Chief
  tools (`chiefLevel` in `server/chief-level.ts`). However, `applyTeamSetup`
  refuses a plan with `newTeams` when the requester does not have
  `chiefOfStaff` set, so it cannot create a department. It can still add bots to
  its own department (`hasTeamAuthority` in `server/peer-roster.ts`). No committed test covers this refusal. A
  throwaway test against `Store` confirmed it on 2026-12-18. The message the
  person then sees in chat is unverified.
- **Other bots.** The Chief-only tools (`create_bot`, `list_team_setup`,
  `propose_team_setup`, `suggest_team` and others) are not listed for them
  (`CHIEF_ONLY_TOOL_NAMES` in `server/drivers/agents-catalog.ts`). If such a bot
  calls the server directly, the server refuses it (`createInternalChiefTeamRoutes`
  in `server/routes/internal-chief-team.ts`, test "refuses any other bot before it
  reads anything"; `TeamSetupRequestService.chief` in
  `server/team-setup-requests.ts`; "lets only a Chief read the team library from
  its turn" in `server/index.test.ts`).
- **Invited members.** On a Team Cloud, a member's own Seira has Chief tools
  only when that member is an Owner or Admin. A User's Seira has none and is
  refused (`chiefLevel`; "holds a Chief's tools, never more than its member: a
  User's Seira holds none" in `server/default-bot.test.ts`; "refuses a Team
  Cloud User's Seira, which holds no more than its member" in
  `server/team-setup-requests.test.ts`). A Cloud home turn that its owner did
  not drive, such as a guest's turn, does not apply the plan. It shows a card
  that waits for the owner (`appliesDirectly` in `server/index.ts`;
  `server/direct-apply.test.ts`; "waits on the owner's card when the turn is not
  the owner's, and applies only after their answer" in
  `server/team-setup-requests.test.ts`). Unverified: what happens when a member
  of a self-hosted shared desktop asks the owner's Chief to create a department.
  No test for that case was found.

## Assertions and failure boundaries

The deterministic scenario checks unknown models, spoofed caller identity,
coalescing, denial, approval, duplicate decisions, scope grants, default-model
changes, team moves, stale target edits, separate deletion and exactly one
requester continuation per decision, unless the user stops the conversation.
For both direct tasks and rooms it denies while Clive is still running, then
presses Stop and checks that neither a fresh provider generation nor a reply
appears, including after a duplicate decision. It also verifies that forged Origin
headers from an active loopback bot cannot approve setup or deletion. A
trusted desktop or paired owner can review; headless local-browser approval
waits until every bot is idle. Denial is always safe to accept.

Domain and Store tests cover injected permission fields, hidden/unauthorized
targets, peer restrictions, busy/deleted/stale targets and source conversations,
closed cards, the 60-character/100-team boundaries, model incompatibility,
failed writes, receipt replay, and reload preservation of legacy task settings.
Stopping or deleting the requesting conversation does not resurrect its card.

All bot changes, new-team grants and the result receipt use one atomic
`bots.json` write before publishing bot mutations. The separate team registry
is saved first: if the bot write subsequently fails, an empty named team can
remain, but no bot, model, membership or Chief-access changes are applied.
Bot-record removal similarly saves its receipt before deleting bot data, but
external computers cannot join that file transaction. With several independent
providers, one owned computer can be removed before a later provider fails; the
bot stays, the completed cleanup is not rolled back, and a retry safely
rediscovers and removes what remains. The deletion write-failure fixture has no
owned external computer: it obstructs the exact temporary `bots.json`
destination, exercises the real DELETE lifecycle, and checks that the complete
bot, conversations, routines, webhooks and solo/shared calendar calls are
unchanged in memory and on disk. It restores that fixture file and retries
successfully; unrelated call guests remain. No production fault hook is used.
Later cleanup failure is reported distinctly from a failed/unapplied setup.

## Recorded app and real-model checks — 2026-09-13

The real renderer was driven through `control:seira ui` in an isolated fixture:
Clive's pending card displayed the exact Research/Mira setup and scope grant;
Cancel received initial focus, Apply setup was the sole positive action, and
no Always allow option appeared. Clicking Apply setup created Mira, cleared
the pending composer, showed Team setup applied, and rendered one automatic
continuation. Screenshot and retained log were saved by the verification run.
This checks the shared React review UI, not native desktop packaging.

A separate isolated run with each of **real Codex gpt-5.6-luna** and
**gpt-5.6-sol** received an ordinary-language request (no tool instructions).
Each called `list_team_setup` and
`propose_team_setup` once, proposed exactly Mira/Research, Patch/Engineering and
Quill/Growth using a connected model, then reported success after one approval
without asking again. These are two dated model-following samples, not a guarantee
of every provider or task. The temporary authentication copy and fixture data
were removed after the run; only bounded result evidence was retained.

The combined main-based integration was repeated with real Luna after the
registry/import fixes: exactly one review created all three requested bots with
the selected model and Chief grants, then the Chief continued. Evidence:
`/tmp/seira-live-team-0913.MwRY2k/setup-gpt-5.6-luna-1789255036346/result.json`.

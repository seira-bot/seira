import { mkdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import type { ProviderAdapter, ProviderInstance, RuntimeEvent, RuntimeEventListener, SendTurnInput } from "../contracts.ts";
import { ledgerCost } from "../model-prices.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import { openRuntimeStore, type RuntimeStore } from "../runtime/store.ts";
import { assertWithinBudget } from "../spend.ts";
import { Store } from "../store.ts";
import type { PlannedTask, SubagentEngine } from "../subagent-groups/plan.ts";
import type { CountedTurn } from "../subagent-groups/spending.ts";
import { LOCAL_APPROVER, planDigest } from "../subagent-groups/store.ts";
import { createGroupWorkspaces } from "../subagent-groups/workspaces.ts";
import { noteUsage, resetUsageTotalsForTests, type UsageCapsConfig } from "../usage-caps.ts";
import { appendUsage, flushUsageLedger, readUsage, type UsageRow } from "../usage-ledger.ts";
import { createGroupSpending, type GroupSpendingDeps } from "./subagent-group-spending.ts";
import { createSubagentGroupsHost, type SubagentGroupsHost } from "./subagent-groups-host.ts";
import { createUsageCapGate } from "./usage-cap-gate.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import { BINDING } from "../testing/provider-binding.ts";

vi.mock("../subagent-groups/provider-binding.ts", async (actual) => ({
  ...await actual<typeof import("../subagent-groups/provider-binding.ts")>(),
  createProviderBinder: (_records: unknown, registry: Pick<ProviderRegistry, "get">) => ({ bind: async (route: { instanceId: string }) => ({ instance: registry.get(route.instanceId), binding: BINDING }) }),
}));

type Said = Partial<RuntimeEvent> & { type: RuntimeEvent["type"] };
type Play = (say: (event: Said) => void, turn: SendTurnInput) => void;

const task = (id: string, more: Partial<PlannedTask> = {}): PlannedTask => ({
  id, title: `Task ${id}`, instructions: id, job: "research", access: "none", writes: [], after: [],
  selection: { instanceId: "one", model: "claude-opus-5-6" }, approvalMode: "ask", provider: BINDING, skipped: [], ...more,
});
const engine: SubagentEngine = { instanceId: "one", driverKind: "claudeAgent", displayName: "One", enabled: true, snapshot: { state: "available", authenticated: true },
  models: { default: "claude-opus-5-6", options: [{ id: "claude-opus-5-6", label: "Opus" }] }, guestTurns: "confined" };
const done = (cost: number | null): Play => (say) => {
  say({ type: "item.completed", itemType: "assistant_text", text: "Found it." });
  say({ type: "turn.completed", ok: true, cost, usage: { input: 1_000, output: 200, cachedInput: 400 } });
};

let caps: UsageCapsConfig | undefined;
let plays: Record<string, Play>;
let started: string[];
let open: Array<{ runtime: RuntimeStore; host: SubagentGroupsHost }>;

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  resetUsageTotalsForTests();
  caps = undefined;
  plays = {};
  started = [];
  open = [];
});
afterEach(async () => {
  for (const { runtime, host } of open) { host.close(); runtime.close(); }
  await flushUsageLedger(DATA_DIR);
});

function adapter(): ProviderAdapter {
  const listeners = new Set<RuntimeEventListener>(), running = new Set<string>();
  const say = (threadId: string) => (event: Said) => {
    if (event.type === "turn.completed") running.delete(threadId);
    for (const listener of listeners) listener({ eventId: "e", provider: "claudeAgent", threadId, turnId: "t", createdAt: "", ...event } as RuntimeEvent);
  };
  return {
    provider: "claudeAgent", capabilities: { sessionModelSwitch: "unsupported", guestTurns: "confined" },
    sendTurn: async (turn) => { started.push(turn.text); running.add(turn.threadId); plays[turn.text]?.(say(turn.threadId), turn); return { turnId: "t" }; },
    interruptTurn: async (threadId) => { say(threadId)({ type: "turn.completed", ok: false, stopReason: "interrupted", cost: null }); },
    respondToRequest: async () => "rejected", hasSession: (threadId) => running.has(threadId), stopAll: async () => {},
    onEvent: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

function boot(over: Partial<GroupSpendingDeps> = {}) {
  const store = new Store(() => ({ instanceId: "one", model: "claude-opus-5-6" }));
  const runtime = openRuntimeStore(join(DATA_DIR, "runtime.db"));
  const gate = createUsageCapGate({ dataDir: DATA_DIR, caps: () => caps, botName: (id) => store.bot(id)?.name, notice: () => {}, log: () => {}, env: {} });
  const instance = { driverKind: "claudeAgent", adapter: adapter() } as unknown as ProviderInstance;
  const host = createSubagentGroupsHost({
    groups: runtime.groups, store, onChange: (listener) => store.onChange(listener), registry: { get: () => instance, onReplaced: () => {} },
    engines: async () => [engine], standing: () => ({ approvalMode: "full", mayWrite: true }), known: () => true, keysOf: () => "several", proposer: () => personKey(ada.session), mayPropose: () => true,
    folder: () => DATA_DIR, held: () => false, paused: () => false, language: () => "en", log: () => {}, limits: { group: 1 },
    approver: (auth) => (auth.kind === "session" ? personKey(auth.session) : LOCAL_APPROVER), mayStop: () => true,
    workspaces: createGroupWorkspaces({ storeDir: join(DATA_DIR, "subagent-groups"), workspacesDir: join(DATA_DIR, "group-spaces"), dataDir: DATA_DIR, box: { view: () => null } }),
    notice: { route: (notification) => notification, announce: () => {} },
    spending: createGroupSpending({
      store, assertWithinBudget: () => {}, capRefusal: (botId) => gate.refusal(botId, true, "en"), driverKind: () => "claudeAgent", log: () => {},
      payer: (approvedBy) => (approvedBy === LOCAL_APPROVER ? { kind: "owner" } : { kind: "user", email: "Ada@acme.test", label: "Laptop" }),
      book(row, tokensReported) {
        const booked: UsageRow = { ...row, ...(tokensReported || row.costUsd !== null ? ledgerCost(row, null) : { costUsd: null }), at: new Date().toISOString() };
        noteUsage(DATA_DIR, booked, appendUsage(DATA_DIR, booked));
      },
      ...over,
    }),
  });
  open.push({ runtime, host });
  host.start();
  const bot = store.createBot({ name: "Scout" });
  const at = { botId: bot.id, threadId: store.createTask(bot.id, "Launch", false)!.threadId };
  const approve = async (auth: RequestAuth, ...tasks: PlannedTask[]) => {
    // Stored as it is: the planner would choose the level and the model itself.
    const limits = { group: 1, taskMs: 3_600_000, groupMs: 3_600_000 }, id = randomUUID(), digest = planDigest(tasks, limits);
    host.grants.set(auth.kind === "session" ? personKey(auth.session) : LOCAL_APPROVER, [{ instanceId: "one" }]);
    runtime.groups.insert({ version: 1, id, chat: at, phase: "proposed", limits, digest, createdAt: Date.now(), tasks: tasks.map((plan) => ({ plan, status: "queued", starts: 0 })) });
    expect(await host.approve(id, digest, auth)).toMatchObject({ ok: true });
    return id;
  };
  const isOver = (id: string) => vi.waitFor(() => expect(host.get(id)).toMatchObject({ phase: "delivered" }), { timeout: 5_000 });
  const said = () => store.messagesFor(at.threadId).filter((message) => message.kind === "text" && message.from).map((message) => message.text ?? "");
  return { store, host, at, approve, over: isOver, said, usage: () => store.taskByThread(at.botId, at.threadId)?.usage };
}
const ada = { kind: "session", scopes: [], session: { id: "s2", email: "ada@acme.test" } } as unknown as RequestAuth & { kind: "session" };
const local: RequestAuth = { kind: "loopback", scopes: [] };
async function rows(): Promise<UsageRow[]> {
  await flushUsageLedger(DATA_DIR);
  return readUsage(DATA_DIR, { from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 1_000) });
}

it("counts a task's turn once, for the group's chat and the person who approved", async () => {
  plays.a = done(0.25);
  const { store, at, approve, over, usage } = boot();
  store.addTaskUsage(at.botId, at.threadId, { input: 10, output: 5, costUsd: 0.5, context: { tokens: 15, window: 100 } });
  await over(await approve(ada, task("a")));
  expect(await rows()).toEqual([expect.objectContaining({
    botId: at.botId, botName: "Scout", threadId: at.threadId, instanceId: "one", driverKind: "claudeAgent", model: "claude-opus-5-6",
    input: 1_000, output: 200, cachedInput: 400, costUsd: 0.25, costSource: "reported", trigger: { kind: "user", email: "Ada@acme.test", label: "Laptop" }, outcome: { status: "ok" },
  })]);
  expect(usage()).toMatchObject({ input: 1_010, output: 205, costUsd: 0.75, turns: 2, lastTurn: { input: 10, output: 5, costUsd: 0.5 }, context: { tokens: 15, window: 100 } });
});

it("counts what a failed and a stopped turn used, the latter by what the engine had reported", async () => {
  plays.a = (say) => say({ type: "turn.completed", ok: false, stopReason: "max_tokens", cost: 0.1, usage: { input: 50, output: 5 } });
  plays.b = (say) => {
    say({ type: "thread.token-usage.updated", itemId: "one", input: 100_000, output: 10 });
    say({ type: "thread.token-usage.updated", itemId: "two", input: 200_000, output: 20 });
  };
  const { host, at, approve, over } = boot();
  const id = await approve(local, task("a"), task("b"));
  await vi.waitFor(() => expect(started).toEqual(["a", "b"]));
  host.stopChat(at.threadId);
  await over(id);
  const [failed, stopped, ...more] = await rows();
  expect(more).toEqual([]);
  expect(failed).toMatchObject({ input: 50, costUsd: 0.1, trigger: { kind: "owner" }, outcome: { status: "error", reason: "max_tokens" } });
  expect(stopped).toMatchObject({ input: 300_000, output: 30, costSource: "estimated", outcome: { status: "interrupted" } });
  expect(stopped!.costUsd).toBeGreaterThan(0);
});

it("starts no task once the one before reached a limit, says so, and skips what waits for it", async () => {
  plays = { a: done(0.6), b: done(0.6), c: done(0.6), d: done(0.6) };
  const { at, approve, over, said } = boot();
  caps = { stops: "everything", bots: { [at.botId]: { dailyUsd: 1 } } };
  await over(await approve(ada, task("a"), task("b"), task("c"), task("d", { after: ["c"] })));
  expect(started).toEqual(["a", "b"]);
  expect(await rows()).toHaveLength(2);
  expect(said()).toEqual([expect.stringMatching(/\*\*Task c\*\*: did not finish \(Not started: Scout’s daily usage cap \(\$1\.00\) is reached\.[^]*\*\*Task d\*\*: did not start, because "Task c" did not finish/)]);
});

it("lets a cap that stops only unattended work pass, as the person waits for the group", async () => {
  plays = { a: done(2), b: done(2) };
  const { at, approve, over } = boot();
  caps = { stops: "unattended", bots: { [at.botId]: { dailyUsd: 1 } } };
  await over(await approve(ada, task("a"), task("b")));
  expect(started).toEqual(["a", "b"]);
});

it.each<[string, Partial<GroupSpendingDeps>, string]>([
  ["the monthly spend limit is reached", { assertWithinBudget: () => { noteUsage(DATA_DIR, { at: new Date().toISOString(), threadId: "t", botId: "b", costUsd: 5, input: 0, output: 0 }, new Promise(() => {})); assertWithinBudget({ budgets: { monthlyUsd: 1 } }, DATA_DIR, new Date(), () => true); } }, "Not started: this workspace has reached its monthly spend limit of $1.00"],
  ["the limits cannot be read", { capRefusal: () => { throw new Error("EIO /private/place"); } }, "Not started: the spending limits could not be checked."],
])("starts nothing when %s", async (_name, limits, text) => {
  const { approve, over, said } = boot(limits);
  await over(await approve(ada, task("a")));
  expect(started).toEqual([]);
  expect(said()[0]).toContain(text);
  expect(await rows()).toEqual([]);
});

it("asks each limit again for a message to a task that runs, and lets none pass when a limit cannot be read", () => {
  const store = { bot: () => null, addTaskUsage: () => null } as unknown as GroupSpendingDeps["store"], chat = { botId: "b", threadId: "t" };
  let cap: string | null = null, budget = false, broken = false;
  const spending = createGroupSpending({
    store, payer: () => ({ kind: "owner" }), driverKind: () => undefined, book: () => {}, log: () => {},
    assertWithinBudget: () => { if (budget) throw Object.assign(new Error("over the budget"), { status: 402 }); },
    capRefusal: () => { if (broken) throw new Error("EIO"); return cap; },
  });
  expect(spending.reached(chat)).toBe(false);
  cap = "The daily usage cap is reached.";
  expect(spending.reached(chat)).toBe(true);
  cap = null; budget = true;
  expect(spending.reached(chat)).toBe(true);
  budget = false; broken = true;
  expect(spending.reached(chat)).toBe(true);
});

/** What one turn of a task that this person approved is booked as. */
function booked(approvedBy: string, more: Partial<GroupSpendingDeps>, turn: Partial<CountedTurn> = {}) {
  const calls: Array<Parameters<GroupSpendingDeps["book"]>> = [];
  const spending = createGroupSpending({ store: { bot: () => null, addTaskUsage: () => null } as unknown as GroupSpendingDeps["store"], assertWithinBudget: () => {}, capRefusal: () => null,
    payer: () => ({ kind: "owner" }), driverKind: () => undefined, book: (...call) => { calls.push(call); }, log: () => {}, ...more });
  const start = spending.start({ chat: { botId: "b", threadId: "t" }, approvedBy, task: task("a") });
  if (start.ok) start.count({ turnId: "t", startedAt: 0, endedAt: 1, status: "ok", tokens: { input: 1, output: 1 }, costUsd: 1, ...turn });
  return calls;
}

it("marks a turn whose engine reported nothing as one without a known price", () => {
  expect(booked("p_a", {}, { tokens: null, costUsd: null })).toEqual([[expect.objectContaining({ input: 0, output: 0, costUsd: null, usageStatus: "unavailable" }), false]]);
  expect(booked("p_a", {})[0]![1]).toBe(true);
});

it("keeps the result of a task whose usage could not be stored", async () => {
  plays.a = done(0.1);
  const { approve, over, said } = boot({ book: () => { throw new Error("disk full"); } });
  await over(await approve(ada, task("a")));
  expect(said()[0]).toContain("Found it.");
});

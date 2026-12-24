// The approval of a group holds only for the endpoint and the account that its providers had: the real binding, over restarts.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import type { ProviderAdapter, ProviderIdentity, ProviderInstance, RuntimeEvent, RuntimeEventListener } from "../contracts.ts";
import type { RequestAuth } from "../request-auth.ts";
import { openRuntimeStore, type RuntimeStore } from "../runtime/store.ts";
import { Store } from "../store.ts";
import type { SubagentEngine } from "../subagent-groups/plan.ts";
import type { SubagentGroup } from "../subagent-groups/store.ts";
import { createGroupWorkspaces } from "../subagent-groups/workspaces.ts";
import { createSubagentGroupsHost, type SubagentGroupsHost, type SubagentGroupsHostDeps } from "./subagent-groups-host.ts";

const ADA = "p_ada", KEY = "sk-test-0123456789", asked = { kind: "session", scopes: [], session: { id: ADA } } as unknown as RequestAuth;
const engine = (instanceId: string): SubagentEngine => ({ instanceId, driverKind: "claudeAgent", displayName: instanceId, enabled: true, snapshot: { state: "available", authenticated: true },
  models: { default: "m", options: [{ id: "m", label: "M" }] }, guestTurns: "confined" });
const proposal = (...providers: string[]) => ({ tasks: providers.map((provider) => ({ id: provider, title: provider, instructions: "Look.", job: "research", access: "none", models: [{ provider, model: "m" }] })) });

/** What each provider reaches. A turn answers only when the test says so. */
let reaches: Record<string, ProviderIdentity | null>;
let identityOf: (id: string) => Promise<ProviderIdentity | null>;
let turns: string[], lines: string[];
let finish: Map<string, () => void>;
let replaced: (instanceId: string) => void;
let instances: Map<string, ProviderInstance>;
let open: { runtime: RuntimeStore; host: SubagentGroupsHost } | null;

function provider(id: string): ProviderInstance {
  const listeners = new Set<RuntimeEventListener>(), running = new Set<string>();
  const say = (threadId: string, event: Partial<RuntimeEvent>) => {
    if (event.type === "turn.completed") running.delete(threadId);
    for (const listener of listeners) listener({ eventId: "e", provider: "claudeAgent", threadId, turnId: "t", createdAt: "", ...event } as RuntimeEvent);
  };
  const adapter: ProviderAdapter = {
    provider: "claudeAgent", capabilities: { sessionModelSwitch: "unsupported", guestTurns: "confined" },
    sendTurn: async ({ threadId }) => {
      turns.push(id);
      running.add(threadId);
      finish.set(id, () => { say(threadId, { type: "item.completed", itemType: "assistant_text", text: "Found it." }); say(threadId, { type: "turn.completed", ok: true }); });
      return { turnId: "t" };
    },
    interruptTurn: async (threadId) => { say(threadId, { type: "turn.completed", ok: false, stopReason: "interrupted" }); },
    respondToRequest: async () => "rejected", hasSession: (threadId) => running.has(threadId), stopAll: async () => {},
    onEvent: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  return { instanceId: id, driverKind: "claudeAgent", adapter, identity: () => identityOf(id) } as unknown as ProviderInstance;
}

/** One start of the server on the same data folder, with new instances of the providers. */
function boot(over: Partial<SubagentGroupsHostDeps> = {}) {
  instances = new Map(Object.keys(reaches).map((id) => [id, provider(id)]));
  const store = new Store(() => ({ instanceId: "one", model: "m" })), runtime = openRuntimeStore(join(DATA_DIR, "runtime.db"));
  const host = createSubagentGroupsHost({
    groups: runtime.groups, store, onChange: (listener) => store.onChange(listener),
    registry: { get: (id) => instances.get(id) ?? null, onReplaced: (listener) => { replaced = listener; } },
    engines: async () => [...instances.keys()].map(engine), standing: () => ({ approvalMode: "full", mayWrite: true }), known: () => true, keysOf: () => "several", proposer: () => ADA, mayPropose: () => true,
    folder: () => DATA_DIR, held: () => false, paused: () => false, approver: (auth) => (auth.kind === "session" ? auth.session.id : null), mayStop: (auth) => auth.kind === "session", language: () => "en", log: (line) => { lines.push(line); },
    workspaces: createGroupWorkspaces({ storeDir: join(DATA_DIR, "subagent-groups"), workspacesDir: join(DATA_DIR, "group-spaces"), dataDir: DATA_DIR, box: { view: () => null } }),
    spending: { start: () => ({ ok: true, count: () => {} }), reached: () => false }, notice: { route: (notification) => notification, announce: () => {} }, ...over,
  });
  open = { runtime, host };
  host.grants.set(ADA, Object.keys(reaches).map((instanceId) => ({ instanceId })));
  host.start();
  return { host, store, runtime };
}
function end() { open?.host.close(); open?.runtime.close(); open = null; }
async function proposed(host: SubagentGroupsHost, store: Store, ...providers: string[]): Promise<SubagentGroup> {
  const bot = store.createBot({ name: "Scout" }), { threadId } = store.createTask(bot.id, "Launch", false)!;
  const answer = await host.propose({ botId: bot.id, threadId }, proposal(...providers));
  if (!answer.ok) throw new Error(JSON.stringify(answer));
  return answer.group;
}
const tasksOf = (host: SubagentGroupsHost, id: string) => (host.get(id) as SubagentGroup).tasks;
const until = (check: () => void) => vi.waitFor(check, { timeout: 15_000 });

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  reaches = { one: { endpoint: "https://one.test", account: KEY }, two: { endpoint: "https://two.test", account: KEY } };
  identityOf = async (id) => reaches[id] ?? null;
  [turns, lines, finish] = [[], [], new Map()];
});
afterEach(end);

const CHANGES = {
  "another endpoint": [{ endpoint: "https://other.test", account: KEY }, "endpoint_changed", "the address of its AI provider is not the approved one"],
  "another key or account": [{ endpoint: "https://one.test", account: "sk-test-another" }, "account_changed", "the account or key of its AI provider is not the approved one"],
  "an account that it cannot name": [null, "account_unknown", "its AI provider could not confirm which account it uses"],
} as const;

describe.each(Object.entries(CHANGES))("a provider with %s", (_name, [now, reason, why]) => {
  it("is refused at the approval, for the whole group, and names the task", async () => {
    const { host, store } = boot(), group = await proposed(host, store, "one", "two");
    reaches.one = now;
    expect(await host.approve(group.id, group.digest, asked)).toEqual({ ok: false, reason: "provider_changed", tasks: [{ taskId: "one", reason }] });
    expect([(host.get(group.id) as SubagentGroup).phase, turns]).toEqual(["proposed", []]);
  });

  it("is refused at a start after the approval, and no other takes its place", async () => {
    const { host, store } = boot({ limits: { group: 1 } }), group = await proposed(host, store, "one", "two");
    expect(await host.approve(group.id, group.digest, asked)).toMatchObject({ ok: true });
    await until(() => expect(turns).toEqual(["one"]));
    reaches.two = now && { ...now, endpoint: now.endpoint.replace("one.test", "two.test") };
    finish.get("one")!();
    await until(() => expect(tasksOf(host, group.id)[1]).toMatchObject({ status: "failed", outcome: "refused", text: `Not started: ${why}.` }));
    expect(tasksOf(host, group.id)[0]).toMatchObject({ status: "completed" });
    expect(turns).toEqual(["one"]);
  });

  it("is refused when a task that a restart cut starts again", async () => {
    const first = boot(), group = await proposed(first.host, first.store, "one");
    await first.host.approve(group.id, group.digest, asked);
    await until(() => expect(turns).toEqual(["one"]));
    end();
    reaches.one = now;
    const { host } = boot();
    await until(() => expect(tasksOf(host, group.id)[0]).toMatchObject({ status: "failed", outcome: "refused" }));
    expect(turns).toEqual(["one"]);
  });
});

it("goes on over restarts with an unchanged provider, before the approval and after it", async () => {
  const first = boot(), group = await proposed(first.host, first.store, "one");
  end();
  const second = boot();
  expect(await second.host.approve(group.id, group.digest, asked)).toEqual({ ok: true, duplicate: false });
  await until(() => expect(turns).toEqual(["one"]));
  end();
  const { host } = boot();
  await until(() => expect(turns).toEqual(["one", "one"]));
  finish.get("one")!();
  await until(() => expect(tasksOf(host, group.id)[0]).toMatchObject({ status: "completed", starts: 2 }));
});

it("does not keep a result when the account changed outside the app during the turn", async () => {
  const { host, store } = boot(), group = await proposed(host, store, "one");
  await host.approve(group.id, group.digest, asked);
  await until(() => expect(turns).toEqual(["one"]));
  reaches.one = { endpoint: "https://one.test", account: "someone else" };
  finish.get("one")!();
  await until(() => expect(tasksOf(host, group.id)[0]).toMatchObject({ status: "failed", outcome: "denied" }));
  expect(JSON.stringify(host.get(group.id))).not.toContain("Found it.");
});

it("ends the running tasks of a provider that is made anew, and of no other, but not at a shutdown", async () => {
  const { host, store } = boot(), group = await proposed(host, store, "one", "two");
  await host.approve(group.id, group.digest, asked);
  await until(() => expect([...turns].sort()).toEqual(["one", "two"]));
  replaced("one");
  await until(() => expect(tasksOf(host, group.id).map(({ status }) => status)).toEqual(["cancelled", "running"]));
  host.close();
  replaced("two");
  expect(tasksOf(host, group.id)[1]).toMatchObject({ status: "running" });
});

it("does not offer a plan for a provider that cannot name its account", async () => {
  reaches.one = null;
  const { host, store } = boot();
  await expect(proposed(host, store, "one", "two")).rejects.toThrow('"code":"no_model","taskId":"one","refused":[{"choice":{"provider":"one","model":"m"},"reason":"account_unknown"}]');
});

it("starts nothing for a person who left while the providers were asked", async () => {
  let here = true, answer: (() => void) | undefined;
  const { host, store } = boot({ approver: () => (here ? ADA : null) }), group = await proposed(host, store, "one");
  identityOf = async (id) => { await new Promise<void>((resolve) => { answer = resolve; }); return reaches[id] ?? null; };
  const waiting = host.approve(group.id, group.digest, asked);
  await until(() => expect(answer).toBeDefined());
  here = false;
  answer!();
  expect(await waiting).toEqual({ ok: false, reason: "not_yours" });
  expect(turns).toEqual([]);
});

/** Holds the next answer of the providers until the test lets it go. */
function hold() {
  let go: (() => void) | undefined;
  identityOf = async (id) => { if (!go) await new Promise<void>((resolve) => { go = resolve; }); return reaches[id] ?? null; };
  return { asked: () => until(() => expect(go).toBeDefined()), go: () => go!() };
}

it.each([
  ["who asks", { by: "p_bo" }, { ok: true, duplicate: false }], ["a pause", { paused: true }, { ok: false, reason: "held" }],
])("approves by what holds after the providers answered: %s", async (_name, change, answer) => {
  let now: { by: string; paused: boolean } = { by: ADA, paused: false };
  const { host, store } = boot({ approver: () => now.by, paused: () => now.paused }), group = await proposed(host, store, "one"), held = hold();
  const waiting = host.approve(group.id, group.digest, asked);
  await held.asked();
  now = { ...now, ...change };
  held.go();
  expect(await waiting).toEqual(answer);
  expect((host.get(group.id) as SubagentGroup).approvedBy).toBe(answer.ok ? "p_bo" : undefined);
});

describe("a proposal whose providers take long to answer", () => {
  const world = { held: false, paused: false, keys: "several" };
  type World = ReturnType<typeof boot> & { botId: string };
  it.each<[string, (one: World) => void, string]>([
    ["the server got a new owner", ({ host }) => host.endAll(), "not_here"],
    ["the bot was deleted", ({ store, botId }) => { store.deleteBot(botId); }, "not_here"],
    ["the bot was paused", () => { world.paused = true; }, "not_here"],
    ["the server is held", () => { world.held = true; }, "held"],
    ["the model was taken back", ({ host }) => host.grants.set(ADA, []), "problems"],
    ["the keys stand for others", () => { world.keys = "own:"; }, "problems"],
  ])("is not stored once %s", async (_name, change, reason) => {
    Object.assign(world, { held: false, paused: false, keys: "several" });
    let store: Store | undefined;
    const booted = boot({ held: () => world.held, paused: () => world.paused, keysOf: () => world.keys, standing: ({ botId }) => (store?.bot(botId) ? { approvalMode: "full", mayWrite: true } : null) });
    store = booted.store;
    const bot = store.createBot({ name: "Scout" }), chat = { botId: bot.id, threadId: store.createTask(bot.id, "Launch", false)!.threadId }, holding = hold();
    const waiting = booted.host.propose(chat, proposal("one"));
    await holding.asked();
    change({ ...booted, botId: bot.id });
    holding.go();
    expect(await waiting).toMatchObject({ ok: false, reason });
    expect(booted.runtime.groups.stoppableIds()).toEqual([]);
  });
});

it("asks a provider once for several tasks on one model, and with the task's folder at a start", async () => {
  const { host, store } = boot(), asks = vi.fn(async (_turn: { model: string; cwd?: string }) => reaches.one!);
  instances.get("one")!.identity = asks;
  const bot = store.createBot({ name: "Scout" }), [task] = proposal("one").tasks;
  const answer = await host.propose({ botId: bot.id, threadId: store.createTask(bot.id, "Launch", false)!.threadId }, { tasks: ["a", "b", "c"].map((id) => ({ ...task, id })) });
  if (!answer.ok) throw new Error(JSON.stringify(answer));
  expect(asks).toHaveBeenCalledTimes(1);
  await host.approve(answer.group.id, answer.group.digest, asked);
  await until(() => expect(turns.length).toBeGreaterThan(0));
  expect(asks.mock.calls.slice(0, 3).map(([{ cwd }]) => typeof cwd)).toEqual(["undefined", "undefined", "string"]);
});

it("forgets what the providers were when the server gets a new owner", async () => {
  const { host, store, runtime } = boot();
  await proposed(host, store, "one");
  expect(runtime.groups.providers.get({ instanceId: "one", model: "m" })).toBeDefined();
  host.endAll();
  expect(runtime.groups.providers.get({ instanceId: "one", model: "m" })).toBeUndefined();
});

it("puts neither the key nor the address in the database, the log or an answer", async () => {
  const { host, store, runtime } = boot(), group = await proposed(host, store, "one");
  await host.approve(group.id, group.digest, asked);
  await until(() => expect(turns).toEqual(["one"]));
  identityOf = async () => { throw new Error(`cannot read ${KEY}`); };
  const again = await proposed(host, store, "two").catch((error: Error) => error.message);
  runtime.close();
  open = null;
  host.close();
  const all = readFileSync(join(DATA_DIR, "runtime.db"), "latin1") + lines.join() + JSON.stringify([group, again]);
  expect(lines.join()).toContain("could not be read");
  for (const text of [KEY, "one.test"]) expect(all).not.toContain(text);
});

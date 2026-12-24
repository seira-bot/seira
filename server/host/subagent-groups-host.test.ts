import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Notification } from "../../shared/notification.ts";
import { DATA_DIR, NATIVE_DIR } from "../config.ts";
import { recentNotificationLog } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import { openRuntimeStore, type RuntimeStore } from "../runtime/store.ts";
import { Store } from "../store.ts";
import type { PlannedTask, SubagentEngine } from "../subagent-groups/plan.ts";
import { planDigest, type SubagentGroup } from "../subagent-groups/store.ts";
import type { TaskRun, TaskRunResult } from "../subagent-groups/scheduler.ts";
import { createGroupWorkspaces } from "../subagent-groups/workspaces.ts";
import { createSubagentGroupsHost, type SubagentGroupsHost, type SubagentGroupsHostDeps } from "./subagent-groups-host.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import { BINDING } from "../testing/provider-binding.ts";

vi.mock("../subagent-groups/provider-binding.ts", async (actual) => ({
  ...await actual<typeof import("../subagent-groups/provider-binding.ts")>(),
  createProviderBinder: (_records: unknown, registry: Pick<ProviderRegistry, "get">) => ({ bind: async (route: { instanceId: string }) => ({ instance: registry.get(route.instanceId), binding: BINDING }) }),
}));

const task = (id: string, more: Partial<PlannedTask> = {}): PlannedTask => ({
  id, title: `Task ${id}`, instructions: "Look.", job: "research", access: "none", writes: [], after: [],
  selection: { instanceId: "claude", model: "opus" }, approvalMode: "ask", provider: BINDING, skipped: [], ...more,
});
const ADA = "p_ada", BO = "p_bo";
/** A request of this person. */
const asked = (id: string) => ({ kind: "session", scopes: [], session: { id } }) as unknown as RequestAuth;
const RUNTIME = join(DATA_DIR, "runtime.db"), FILES = join(DATA_DIR, "subagent-groups");

let live: Map<string, { run: TaskRun; end(result: TaskRunResult): void }>;
let announced: Notification[];
let open: Array<{ runtime: RuntimeStore; host: SubagentGroupsHost; off(): void }>;

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  vi.useFakeTimers();
  live = new Map();
  announced = [];
  open = [];
});
afterEach(() => {
  for (const { runtime, host, off } of open) { off(); host.close(); runtime.close(); }
  vi.useRealTimers();
});

/** One start of the server on the same data folder. */
function boot(over: Partial<SubagentGroupsHostDeps> = {}, start = true) {
  const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
  const runtime = openRuntimeStore(RUNTIME);
  let off = () => {};
  const host = createSubagentGroupsHost({
    groups: runtime.groups, store, onChange: (listener) => { off = store.onChange(listener); }, registry: { get: () => null, onReplaced: () => {} },
    engines: async () => [], standing: () => EVERYTHING, known: () => true, keysOf: () => "several", proposer: () => ADA, mayPropose: () => true, folder: () => DATA_DIR, held: () => false, paused: () => false, approver: (auth) => (auth.kind === "session" ? auth.session.id : null), mayStop: (auth) => auth.kind === "session", language: () => "en", log: () => {},
    workspaces: createGroupWorkspaces({ storeDir: FILES, workspacesDir: join(DATA_DIR, "group-spaces"), dataDir: DATA_DIR, box: { view: () => null } }),
    spending: { start: () => ({ ok: true, count: () => {} }), reached: () => false }, notice: { route: (notification) => notification, announce: (notification) => { announced.push(notification); } },
    run: (run) => new Promise((end) => { live.set(run.task.id, { run, end }); }), ...over,
  });
  open.push({ runtime, host, off: () => off() });
  if (start) host.start();
  return { store, host, runtime };
}
/** The process ends without a word. */
function crash() { const { runtime, host, off } = open.pop()!; off(); host.stop(); runtime.close(); }
/** A plan as `planGroup` returned it, stored for the person to look at. */
function propose(chat: SubagentGroup["chat"], tasks: PlannedTask[], taskMs = 3_600_000): SubagentGroup {
  const limits = { group: 3, taskMs, groupMs: 14_400_000 };
  const group: SubagentGroup = { version: 1, id: randomUUID(), chat, phase: "proposed", limits, digest: planDigest(tasks, limits), createdAt: Date.now(), tasks: tasks.map((plan) => ({ plan, status: "queued", starts: 0 })) };
  const { runtime: { groups }, host } = open.at(-1)!;
  // The host notes whom the keys stand for before the first choice.
  host.grants.get(ADA);
  for (const person of [ADA, BO]) groups.grants.set(person, [{ instanceId: "claude" }, { instanceId: "other" }]);
  groups.insert(group);
  return group;
}
const wait = (ms = 300) => vi.advanceTimersByTimeAsync(ms);
const phase = (host: SubagentGroupsHost, id: string) => { const group = host.get(id); return group && group !== "unreadable" ? group.phase : group; };
const sql = (text: string) => { const db = new DatabaseSync(RUNTIME); try { db.exec(text); } finally { db.close(); } };

function chat(store: Store) {
  const bot = store.createBot({ name: "Scout" });
  const { threadId } = store.createTask(bot.id, "Launch", false)!;
  return { botId: bot.id, threadId };
}
const EVERYTHING = { approvalMode: "full" as const, mayWrite: true };
async function approved(host: SubagentGroupsHost, at: { botId: string; threadId: string }, ...tasks: PlannedTask[]): Promise<string> {
  const { id, digest } = propose(at, tasks);
  expect(await host.approve(id, digest, asked(ADA))).toEqual({ ok: true, duplicate: false });
  return id;
}
const said = (store: Store, threadId: string) => store.messagesFor(threadId).filter((message) => message.role === "bot" && message.kind === "text").map((message) => message.text);

describe("the result of a subagent group", () => {
  it("is one message of the bot, in the order of the plan, with why a task has no result", async () => {
    const { store, host } = boot(), at = chat(store);
    const id = await approved(host, at, task("a"), task("b"), task("c", { after: ["b"] }));
    live.get("b")!.end({ ok: false, outcome: "provider_error", text: "out of credit" });
    live.get("a")!.end({ ok: true, text: "It says hello." });
    await wait();
    expect(said(store, at.threadId)).toEqual([[
      "The helpers have finished: 1 of 3 tasks are done.", "**Task a**\n\nIt says hello.",
      "**Task b**: did not finish (out of credit)", "**Task c**: did not start, because \"Task b\" did not finish",
    ].join("\n\n")]);
    expect(phase(host, id)).toBe("delivered");
  });

  it("is in the chat once when the server ended between the message and the note that it was delivered", async () => {
    const first = boot(), at = chat(first.store);
    const id = await approved(first.host, at, task("a"));
    sql("CREATE TRIGGER cut BEFORE UPDATE ON subagent_groups WHEN NEW.phase = 'delivered' BEGIN SELECT RAISE(ABORT, 'cut'); END");
    live.get("a")!.end({ ok: true, text: "Once." });
    await wait();
    expect(phase(first.host, id)).toBe("done");
    expect(said(first.store, at.threadId)).toHaveLength(1);
    crash();
    sql("DROP TRIGGER cut");
    const { store, host } = boot();
    await wait();
    expect(phase(host, id)).toBe("delivered");
    expect(said(store, at.threadId)).toHaveLength(1);
  });

  it("goes nowhere when the chat is gone, and the group is over", async () => {
    const { store, host } = boot(), at = chat(store);
    const id = await approved(host, at, task("a"));
    const { id: proposal } = propose(at, [task("p")]);
    expect(store.deleteTask(at.botId, at.threadId)).not.toBeNull();
    expect(live.get("a")!.run.signal.aborted).toBe(true);
    live.get("a")!.end({ ok: true, text: "too late" });
    await wait();
    expect([phase(host, id), phase(host, proposal)]).toEqual(["delivered", "withdrawn"]);
    expect(store.messagesFor(at.threadId)).toEqual([]);
  });
});

describe("the notification of a result", () => {
  const finished = { kind: "done", title: "Scout finished", body: expect.stringContaining("The helpers have finished: 1 of 1 tasks are done.") };
  const listed = (threadId: string) => recentNotificationLog().filter((entry) => entry.threadId === threadId);

  it("goes once to the person who approved, over a restart before the group was noted as delivered", async () => {
    const people: unknown[] = [];
    const notice: SubagentGroupsHostDeps["notice"] = { route: (notification, person) => { people.push(person); return notification; }, announce: (notification) => { announced.push(notification); } };
    const first = boot({ notice }), at = chat(first.store);
    await approved(first.host, at, task("a"));
    sql("CREATE TRIGGER cut BEFORE UPDATE ON subagent_groups WHEN NEW.phase = 'delivered' BEGIN SELECT RAISE(ABORT, 'cut'); END");
    live.get("a")!.end({ ok: true, text: "Once." });
    await wait();
    crash();
    sql("DROP TRIGGER cut");
    boot({ notice });
    await wait();
    expect(announced).toEqual([expect.objectContaining({ ...finished, botId: at.botId, threadId: at.threadId })]);
    expect(listed(at.threadId)).toEqual([expect.objectContaining(finished)]);
    expect(people).toEqual([ADA]);
  });

  it("still comes once when the server ended between the message and the notification", async () => {
    const first = boot({ notice: { route: () => { throw new Error("cut"); }, announce: () => {} } }), at = chat(first.store);
    const id = await approved(first.host, at, task("a"));
    live.get("a")!.end({ ok: true, text: "Once." });
    await wait();
    expect(phase(first.host, id)).toBe("done");
    expect([said(first.store, at.threadId).length, listed(at.threadId).length]).toEqual([1, 0]);
    crash();
    const { store, host } = boot();
    await wait();
    expect(phase(host, id)).toBe("delivered");
    expect([said(store, at.threadId).length, listed(at.threadId).length, announced.length]).toEqual([1, 1, 1]);
  });

  it("does not come from a bot whose notifications are off, to someone who may not have it, or for a group that was stopped", async () => {
    let seen = true;
    const { store, host } = boot({ notice: { route: (notification) => (seen ? notification : null), announce: (notification) => { announced.push(notification); } } });
    const muted = chat(store), at = chat(store);
    store.patchBot(muted.botId, { notifications: false });
    await approved(host, muted, task("a"));
    live.get("a")!.end({ ok: true, text: "Quiet." });
    await wait();
    await approved(host, at, task("b"));
    host.stopChat(at.threadId);
    live.get("b")!.end({ ok: false, outcome: "provider_error", text: "Stopped." });
    await wait();
    seen = false;
    await approved(host, at, task("c"));
    live.get("c")!.end({ ok: true, text: "Hidden." });
    await wait();
    expect([said(store, muted.threadId).length, said(store, at.threadId).length]).toEqual([1, 2]);
    expect(announced).toEqual([]);
    expect([...listed(at.threadId), ...listed(muted.threadId)]).toEqual([]);
  });
});

it("says with the results that the copy is not kept, only when a task changed the copy", async () => {
  const { host, store } = boot(), at = chat(store);
  const results = () => store.messagesFor(at.threadId).filter((message) => message.subagentGroupReport).map(({ text }) => text!.includes("Your own files are as they were"));
  await approved(host, at, task("w", { job: "write", access: "write", writes: ["src/"], approvalMode: "full" }));
  live.get("w")!.end({ ok: true, text: "Changed." });
  await wait();
  await approved(host, at, task("a"));
  live.get("a")!.end({ ok: true, text: "Found it." });
  await wait();
  await approved(host, at, task("f", { job: "write", access: "write", writes: ["src/"], approvalMode: "full" }));
  live.get("f")!.end({ ok: false, outcome: "provider_error", text: "It broke." });
  await wait();
  expect(results()).toEqual([true, false, false]);
});

describe("what the person allows", () => {
  const both = async () => { const world = boot(), at = chat(world.store); return { ...world, at, id: await approved(world.host, at, task("a"), task("b", { selection: { instanceId: "claude", model: "haiku" } }), task("c", { after: ["a"] })) }; };
  const ended = (...ids: string[]) => ids.map((id) => live.get(id)!.run.signal.aborted);

  it("ends the task that runs, and what waits for it, on a model that is taken back meanwhile", async () => {
    const { host, id } = await both();
    host.grants.set(BO, []);
    expect(ended("a", "b")).toEqual([false, false]);
    host.grants.set(ADA, [{ instanceId: "claude", model: "haiku" }]);
    expect(ended("a", "b")).toEqual([true, false]);
    expect((host.get(id) as SubagentGroup).tasks.map(({ status }) => status)).toEqual(["cancelled", "running", "skipped"]);
  });

  it("ends the tasks above a level that is lowered meanwhile, and no other", async () => {
    let level: "full" | "ask" = "full";
    const { host, store } = boot({ standing: () => ({ ...EVERYTHING, approvalMode: level }) }), at = chat(store);
    await approved(host, at, task("a"), task("w", { job: "write", access: "write", writes: ["src/"], approvalMode: "full" }));
    level = "ask";
    store.patchBot(at.botId, { approvalMode: "ask" });
    await wait(0);
    expect(ended("a", "w")).toEqual([false, true]);
  });

  it("ends every task that changes files once the chat runs without a shell", async () => {
    let mayWrite = true;
    const { host, store } = boot({ standing: () => ({ ...EVERYTHING, mayWrite }) }), at = chat(store);
    await approved(host, at, task("a"), task("w", { job: "write", access: "write", writes: ["src/"], approvalMode: "full" }));
    mayWrite = false;
    host.review();
    await wait(0);
    expect(ended("a", "w")).toEqual([false, true]);
  });

  it("is nothing once the person who approved may no longer use the chat, which the timer sees too", async () => {
    const gone = new Set<string>();
    const { host, store } = boot({ standing: (_chat, person) => gone.has(person) ? null : EVERYTHING }), at = chat(store);
    await approved(host, at, task("a"));
    const { id, digest } = propose(at, [task("b")]);
    await host.approve(id, digest, asked(BO));
    // Past the check that the new chat itself asked for.
    await wait(0);
    gone.add(ADA);
    await wait(0);
    expect(ended("a", "b")).toEqual([false, false]);
    await wait(11_000);
    expect(ended("a", "b")).toEqual([true, false]);
  });

  it("stops nothing, and starts nothing, while it cannot be read", async () => {
    let broken = true;
    const log = vi.fn();
    const { host, store } = boot({ log, standing: () => { if (broken) throw new Error("no access file"); return EVERYTHING; } }), at = chat(store);
    await approved(host, at, task("a"));
    host.review();
    await wait(0);
    expect(ended("a")).toEqual([false]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no access file"));
    broken = false;
  });

  it("is checked for every group, also when one of them cannot be checked", async () => {
    let broken = "", gone = false;
    const { host, store } = boot({ standing: ({ threadId }) => { if (threadId === broken) throw new Error("no access file"); return gone ? null : EVERYTHING; } });
    const first = chat(store), second = chat(store);
    await approved(host, first, task("a"));
    await approved(host, second, task("b"));
    for (const [at, answer] of [[first, [false, true]], [second, [true, true]]] as const) {
      [broken, gone] = [at.threadId, true];
      host.review();
      await wait(0);
      expect(ended("a", "b")).toEqual(answer);
    }
  });

  it("is forgotten, and the running groups end, when the keys come to stand for other people, also while the server is stopped", async () => {
    let keys = "own:";
    const { host, store, runtime } = boot({ keysOf: () => keys }), at = chat(store);
    await approved(host, at, task("a"));
    const { id: proposal } = propose(at, [task("p")]);
    host.review();
    await wait(0);
    expect([ended("a"), runtime.groups.grants.people()]).toEqual([[false], [ADA, BO]]);
    keys = "several";
    expect(host.grants.get(BO)).toEqual([]);
    expect([ended("a"), phase(host, proposal)]).toEqual([[true], "proposed"]);
    host.grants.set(ADA, [{ instanceId: "claude" }]);
    crash();
    expect(boot({ keysOf: () => "several" }).host.grants.get(ADA)).toEqual([{ instanceId: "claude" }]);
    crash();
    expect(boot({ keysOf: () => "own:" }).host.grants.get(ADA)).toEqual([]);
  });

  it("does not fail a sign-out when it cannot be forgotten, and is forgotten later", async () => {
    const here = new Set([ADA, BO]), log = vi.fn();
    const { host, store, runtime } = boot({ log, known: (person) => here.has(person) }), at = chat(store);
    await approved(host, at, task("a"));
    sql("CREATE TRIGGER full BEFORE DELETE ON subagent_group_grants BEGIN SELECT RAISE(ABORT, 'full'); END");
    here.delete(BO);
    expect(() => host.review()).not.toThrow();
    await wait(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("full"));
    expect(runtime.groups.grants.people()).toEqual([ADA, BO]);
    sql("DROP TRIGGER full");
    await wait(11_000);
    expect(runtime.groups.grants.people()).toEqual([ADA]);
  });

  it("is forgotten when the person leaves, is off the sign-in list, or their device is signed out", async () => {
    const here = new Set([ADA, BO]);
    const { host, runtime } = boot({ known: (person) => here.has(person) });
    const allow = (...people: string[]) => { for (const person of people) host.grants.set(person, [{ instanceId: "claude" }]); };
    allow(ADA, BO);
    host.approverLeft(ADA);
    expect(runtime.groups.grants.people()).toEqual([BO]);
    here.delete(BO);
    host.review();
    await wait(0);
    expect(runtime.groups.grants.people()).toEqual([]);
  });

  it("is forgotten when the server gets a new owner", async () => {
    const { host, at } = await both(), { id } = propose(at, [task("p")]);
    host.endAll();
    expect([host.grants.get(ADA), host.approversIn(at.threadId), phase(host, id)]).toEqual([[], [], "withdrawn"]);
  });

  it("does not keep the groups running for a new owner when it cannot be forgotten", async () => {
    const { host, at } = await both();
    sql("CREATE TRIGGER full BEFORE DELETE ON subagent_group_grants BEGIN SELECT RAISE(ABORT, 'full'); END");
    expect(() => host.endAll()).toThrow("full");
    expect([ended("a", "b"), host.approversIn(at.threadId)]).toEqual([[true, true], []]);
  });
});

describe("a proposal", () => {
  const engine = { instanceId: "claude", driverKind: "claudeAgent", enabled: true, snapshot: { state: "available", authenticated: true }, models: { default: "opus", options: [{ id: "opus", label: "Opus" }] }, guestTurns: "confined" } as unknown as SubagentEngine;
  const proposal = { tasks: [{ id: "a", title: "Look", instructions: "Look.", job: "research", models: [{ model: "opus" }] }] };

  it("is stored as the plan that the server made of it, with the models of the person whose chat it is", async () => {
    const { host, store } = boot({ engines: async () => [engine] }), at = chat(store);
    expect(await host.propose(at, proposal)).toMatchObject({ ok: false, reason: "problems", problems: [{ code: "no_model", refused: [{ reason: "not_approved" }] }] });
    host.grants.set(ADA, [{ instanceId: "claude" }]);
    const answer = await host.propose(at, proposal);
    expect(answer).toMatchObject({ ok: true, group: { phase: "proposed", tasks: [{ plan: { selection: { instanceId: "claude", model: "opus" } } }] } });
    expect(await host.propose(at, { tasks: [{ ...proposal.tasks[0], selection: { instanceId: "x", model: "y" } }] })).toMatchObject({ reason: "problems" });
  });

  /** The line of the bot that shows the group, as the chat has it now. */
  const shown = (store: Store, threadId: string) => store.messagesFor(threadId).filter((message) => message.subagentGroup).map(({ role, text, subagentGroup }) => ({ role, text, phase: subagentGroup!.phase, tasks: subagentGroup!.tasks }));
  async function shownPlan(over: Partial<SubagentGroupsHostDeps> = {}) {
    const booted = boot({ engines: async () => [engine], ...over }), at = chat(booted.store);
    booted.host.grants.set(ADA, [{ instanceId: "claude" }]);
    const answer = await booted.host.propose(at, { tasks: [proposal.tasks[0], { ...proposal.tasks[0], id: "b", title: "Then", after: ["a"] }] });
    if (!answer.ok) throw new Error(answer.reason);
    return { ...booted, at, group: answer.group };
  }

  it("has one line in the chat, which says the same after each change up to the end", async () => {
    const { host, store, at, group } = await shownPlan();
    expect(shown(store, at.threadId)).toEqual([{ role: "bot", text: "Helper tasks proposed: 2. Nothing runs until you approve them.", phase: "proposed", tasks: { total: 2, queued: 2, running: 0, completed: 0 } }]);
    expect(store.messagesFor(at.threadId).find((message) => message.subagentGroup?.id === group.id)?.from?.botId).toBe(at.botId);
    expect(await host.approve(group.id, group.digest, asked(ADA))).toMatchObject({ ok: true });
    await wait();
    expect(shown(store, at.threadId)).toEqual([{ role: "bot", text: "Helper tasks are running: 0 of 2 are done.", phase: "running", tasks: { total: 2, queued: 1, running: 1, completed: 0 } }]);
    live.get("a")!.end({ ok: true, text: "Found it." });
    await wait();
    expect(shown(store, at.threadId)[0]!.tasks).toEqual({ total: 2, queued: 0, running: 1, completed: 1 });
    live.get("b")!.end({ ok: true, text: "Done." });
    await wait();
    expect(shown(store, at.threadId)).toEqual([{ role: "bot", text: "The helper tasks are over: 2 of 2 are done.", phase: "done", tasks: { total: 2, queued: 0, running: 0, completed: 2 } }]);
  });

  it("names the message with the results in its line, also when the server ended before it was noted", async () => {
    const { host, store, at, group } = await shownPlan();
    const line = (from: Store) => from.messagesFor(at.threadId).find((message) => message.subagentGroup)!.subagentGroup!;
    await host.approve(group.id, group.digest, asked(ADA));
    live.get("a")!.end({ ok: true, text: "Found it." });
    await wait();
    expect(line(store)).not.toHaveProperty("reportId");
    sql("CREATE TRIGGER cut BEFORE UPDATE ON subagent_groups WHEN NEW.phase = 'delivered' BEGIN SELECT RAISE(ABORT, 'cut'); END");
    live.get("b")!.end({ ok: true, text: "Done." });
    await wait();
    crash();
    sql("DROP TRIGGER cut");
    const next = boot({ engines: async () => [engine] });
    await wait();
    const reports = next.store.messagesFor(at.threadId).filter((message) => message.subagentGroupReport === group.id);
    expect(reports.map(({ text }) => text)).toEqual([expect.stringContaining("The helpers have finished: 2 of 2 tasks are done.")]);
    expect(line(next.store).reportId).toBe(reports[0]!.id);
  });

  it("waits over a restart, runs once for two approvals, and not at all for another digest", async () => {
    const first = await shownPlan(), { group, at } = first;
    crash();
    const { host, store } = boot({ engines: async () => [engine] });
    expect(shown(store, at.threadId)).toMatchObject([{ phase: "proposed" }]);
    expect(await host.approve(group.id, "another", asked(ADA))).toEqual({ ok: false, reason: "plan_changed" });
    await wait();
    expect([phase(host, group.id), live.size]).toEqual(["proposed", 0]);
    const answers = await Promise.all([host.approve(group.id, group.digest, asked(ADA)), host.approve(group.id, group.digest, asked(ADA))]);
    expect(answers).toEqual([{ ok: true, duplicate: false }, { ok: true, duplicate: true }]);
    await wait();
    expect((host.get(group.id) as SubagentGroup).tasks.map((one) => one.starts)).toEqual([1, 0]);
    expect(shown(store, at.threadId)).toMatchObject([{ phase: "running" }]);
  });

  it("runs nothing once a person stopped it, and says so in its line", async () => {
    const { host, store, at, group } = await shownPlan();
    expect(host.stopGroup(group.id, asked(ADA), "a"), "a proposal is withdrawn only whole").toEqual({ ok: false, reason: "over" });
    expect(phase(host, group.id)).toBe("proposed");
    expect(host.stopGroup(group.id, asked(ADA))).toEqual({ ok: true });
    expect(shown(store, at.threadId)).toMatchObject([{ phase: "withdrawn", text: "The proposed helper tasks were withdrawn. Nothing ran." }]);
    expect(await host.approve(group.id, group.digest, asked(ADA))).toEqual({ ok: false, reason: "withdrawn" });
    await wait();
    expect(live.size).toBe(0);
    expect(host.stopGroup(group.id, asked(ADA))).toEqual({ ok: false, reason: "over" });
    expect(host.stopGroup("nowhere", asked(ADA))).toEqual({ ok: false, reason: "unknown" });
  });

  it("is stopped by task or whole, and only by whoever may", async () => {
    const { host, store, at, group } = await shownPlan({ mayStop: (auth) => auth.kind === "session" && auth.session.id === ADA });
    await host.approve(group.id, group.digest, asked(ADA));
    await wait();
    expect(host.stopGroup(group.id, asked(BO))).toEqual({ ok: false, reason: "not_yours" });
    expect(host.may(host.get(group.id) as SubagentGroup, asked(BO))).toEqual({ approve: false, stop: false, changes: false });
    expect(host.may(host.get(group.id) as SubagentGroup, asked(ADA))).toEqual({ approve: false, stop: true, message: true, changes: false });
    expect(live.get("a")!.run.signal.aborted).toBe(false);
    expect(host.stopGroup(group.id, asked(ADA), "b")).toEqual({ ok: true });
    expect(live.get("a")!.run.signal.aborted).toBe(false);
    expect(host.stopGroup(group.id, asked(ADA), "b"), "it is stopped already").toEqual({ ok: false, reason: "over" });
    expect(host.stopGroup(group.id, asked(ADA))).toEqual({ ok: true });
    expect(live.get("a")!.run.signal.aborted).toBe(true);
    expect(shown(store, at.threadId)).toMatchObject([{ phase: "done", tasks: { completed: 0 } }]);
  });

  it("is withdrawn when its line cannot be written, and is not stored for a turn that was stopped meanwhile", async () => {
    const { host, store, runtime } = boot({ engines: async () => [engine] }), at = chat(store);
    host.grants.set(ADA, [{ instanceId: "claude" }]);
    vi.spyOn(store, "appendMessage").mockImplementationOnce(() => { throw new Error("disk full"); });
    await expect(host.propose(at, proposal)).rejects.toThrow("disk full");
    expect(runtime.groups.stoppableIds()).toEqual([]);
    expect(await host.propose(at, proposal, () => false)).toEqual({ ok: false, reason: "not_here" });
    expect(runtime.groups.stoppableIds()).toEqual([]);
    expect(shown(store, at.threadId)).toEqual([]);
  });

  it("takes the place of the one that waits once the person wrote again, and not before", async () => {
    const { host, store, at, group } = await shownPlan(), other = await shownPlan();
    expect(await host.propose(at, proposal)).toEqual({ ok: false, reason: "waiting" });
    vi.setSystemTime(Date.now() + 1_000);
    store.appendMessage(at.threadId, { role: "user", kind: "text", text: "Go on.", automated: true });
    store.appendMessage(at.threadId, { role: "user", kind: "text", text: "From a teammate.", peerAsk: { botId: "b", name: "Bo" } });
    expect(await host.propose(at, proposal), "no person wrote these lines").toEqual({ ok: false, reason: "waiting" });
    store.appendMessage(at.threadId, { role: "user", kind: "text", text: "Only one task." });
    const next = await host.propose(at, proposal);
    expect(next).toMatchObject({ ok: true });
    expect(shown(store, at.threadId)).toMatchObject([{ phase: "withdrawn" }, { phase: "proposed", tasks: { total: 1 } }]);
    expect(await host.approve(group.id, group.digest, asked(ADA))).toEqual({ ok: false, reason: "withdrawn" });
    expect(phase(other.host, other.group.id), "in another chat").toBe("proposed");
  });

  it("may be made again in the same turn after a person stopped it", async () => {
    const { host, at, group } = await shownPlan();
    host.stopGroup(group.id, asked(ADA));
    expect(await host.propose(at, proposal)).toMatchObject({ ok: true });
  });

  it("says that it was withdrawn in a chat that comes back from the Trash", async () => {
    const { store, at, group, host } = await shownPlan();
    store.trashTasks(at.botId, [at.threadId]);
    await wait();
    expect(phase(host, group.id)).toBe("withdrawn");
    expect(store.storedMessages(at.threadId).find((message) => message.subagentGroup)?.subagentGroup).toMatchObject({ phase: "withdrawn" });
  });

  it("has a true line again after a restart that a crash left with an old one, and none waits without a line", async () => {
    const { store, at, group } = await shownPlan(), lone = propose(at, [task("p")]);
    sql(`UPDATE subagent_groups SET phase = 'withdrawn', json = json_set(json, '$.phase', 'withdrawn') WHERE id = '${group.id}'`);
    expect(shown(store, at.threadId)).toMatchObject([{ phase: "proposed" }]);
    crash();
    const next = boot();
    expect(shown(next.store, at.threadId)).toMatchObject([{ phase: "withdrawn", text: "The proposed helper tasks were withdrawn. Nothing ran." }]);
    expect(phase(next.host, lone.id)).toBe("withdrawn");
  });

  it("has a true line after a restart when the disk was full while it ended", async () => {
    const { host, store, at, group } = await shownPlan();
    await host.approve(group.id, group.digest, asked(ADA));
    await wait();
    vi.spyOn(store, "patchMessage").mockImplementation(() => { throw new Error("disk full"); });
    host.stopGroup(group.id, asked(ADA));
    live.get("a")!.end({ ok: false, outcome: "provider_error", text: "stopped" });
    await wait();
    expect([phase(host, group.id), shown(store, at.threadId)[0]!.phase]).toEqual(["delivered", "running"]);
    crash();
    expect(shown(boot().store, at.threadId)).toMatchObject([{ phase: "done" }]);
  });

  it("waits alone after a restart when a crash left an earlier one", async () => {
    const { store, host, at, group } = await shownPlan();
    vi.setSystemTime(Date.now() + 1_000);
    store.appendMessage(at.threadId, { role: "user", kind: "text", text: "Only one task." });
    const next = await host.propose(at, proposal);
    if (!next.ok) throw new Error(next.reason);
    sql(`UPDATE subagent_groups SET phase = 'proposed', json = json_set(json, '$.phase', 'proposed') WHERE id = '${group.id}'`);
    crash();
    const again = boot();
    expect([phase(again.host, group.id), phase(again.host, next.group.id)]).toEqual(["withdrawn", "proposed"]);
    expect(shown(again.store, at.threadId).map((one) => one.phase)).toEqual(["withdrawn", "proposed"]);
  });

  it("still waits after a restart when a crash left a newer one without a line", async () => {
    const { at, group } = await shownPlan();
    vi.setSystemTime(Date.now() + 1_000);
    const lone = propose(at, [task("p")]);
    crash();
    const again = boot();
    expect([phase(again.host, group.id), phase(again.host, lone.id)]).toEqual(["proposed", "withdrawn"]);
    expect(shown(again.store, at.threadId)).toMatchObject([{ phase: "proposed" }]);
  });

  it("is withdrawn in its line before it is removed after 30 days", async () => {
    const { at, group } = await shownPlan();
    crash();
    vi.setSystemTime(Date.now() + 31 * 24 * 60 * 60_000);
    const { host, store } = boot();
    await wait();
    expect(host.get(group.id)).toBeUndefined();
    expect(shown(store, at.threadId)).toMatchObject([{ phase: "withdrawn" }]);
  });

  it("cannot be approved while the bot is paused, nor stopped once it is over", async () => {
    let paused = false;
    const { host, group } = await shownPlan({ paused: () => paused });
    expect(host.may(group, asked(ADA))).toEqual({ approve: true, stop: true, changes: false });
    paused = true;
    expect(host.may(group, asked(ADA))).toEqual({ approve: false, stop: true, changes: false });
    host.stopGroup(group.id, asked(ADA));
    paused = false;
    expect(host.may(host.get(group.id) as SubagentGroup, asked(ADA))).toEqual({ approve: false, stop: false, changes: false });
  });

  it("goes on when its line cannot be changed", async () => {
    const { host, store, at, group } = await shownPlan();
    vi.spyOn(store, "patchMessage").mockImplementation(() => { throw new Error("disk full"); });
    expect(await host.approve(group.id, group.digest, asked(ADA))).toEqual({ ok: true, duplicate: false });
    await wait();
    expect(live.has("a")).toBe(true);
    expect(shown(store, at.threadId)).toMatchObject([{ phase: "proposed" }]);
  });

  it("is checked with what is allowed after the providers answered", async () => {
    let answer: (engines: SubagentEngine[]) => void = () => {};
    const { host, store } = boot({ engines: () => new Promise((resolve) => { answer = resolve; }) }), at = chat(store);
    host.grants.set(ADA, [{ instanceId: "claude" }]);
    const asking = host.propose(at, proposal);
    host.grants.set(ADA, []);
    answer([engine]);
    expect(await asking).toMatchObject({ ok: false, reason: "problems" });
  });

  it("is not checked with a choice that was made when the keys stood for other people", async () => {
    let keys = "own:";
    const { host, store } = boot({ keysOf: () => keys, engines: async () => { keys = "several"; return [engine]; } }), at = chat(store);
    host.grants.set(ADA, [{ instanceId: "claude" }]);
    await wait(0);
    expect(await host.propose(at, proposal)).toEqual({ ok: false, reason: "not_here" });
  });

  it("is refused where the person may not use the chat, and while the bot is paused or the server is held", async () => {
    const engines = async () => [engine];
    for (const [over, reason] of [[{ standing: () => null }, "not_here"], [{ paused: () => true }, "not_here"], [{ held: () => true }, "held"]] as const) {
      const { host, store } = boot({ engines, ...over });
      expect(await host.propose(chat(store), proposal)).toEqual({ ok: false, reason });
      crash();
    }
  });
});

describe("an approval", () => {
  it("counts only from the person whose chat it is, and names them", async () => {
    const { store, host } = boot(), at = chat(store), { id, digest } = propose(at, [task("a")]);
    expect(await host.approve(id, digest, { kind: "loopback", scopes: [] })).toEqual({ ok: false, reason: "not_yours" });
    expect(phase(host, id)).toBe("proposed");
    expect(live.size).toBe(0);
    expect(await host.approve(id, digest, asked(ADA))).toEqual({ ok: true, duplicate: false });
    expect(host.get(id)).toMatchObject({ approvedBy: ADA });
    expect(await host.approve("nothing", digest, asked(ADA))).toEqual({ ok: false, reason: "unknown" });
  });
});

describe("what ends a group from outside", () => {
  it("is a Stop only of the groups whose approver may be stopped", async () => {
    const { store, host } = boot(), at = chat(store);
    await approved(host, at, task("a"));
    const { id, digest } = propose(at, [task("b")]);
    await host.approve(id, digest, asked(BO));
    expect(host.stopChat(at.threadId, () => false)).toBe(false);
    expect(host.stopChat(at.threadId, (approver) => approver === BO)).toBe(true);
    expect([live.get("a")!.run.signal.aborted, live.get("b")!.run.signal.aborted]).toEqual([false, true]);
    expect(host.approversIn(at.threadId)).toEqual([ADA]);
  });

  it("is that its approver left, in whichever chat, which leaves proposals", async () => {
    const { store, host } = boot(), at = chat(store), other = chat(store);
    await approved(host, at, task("a"));
    await approved(host, other, task("b"));
    const { id, digest } = propose(at, [task("c")]), { id: proposal } = propose(at, [task("p")]);
    await host.approve(id, digest, asked(BO));
    host.approverLeft(ADA);
    expect(["a", "b", "c"].map((name) => live.get(name)!.run.signal.aborted)).toEqual([true, true, false]);
    expect(phase(host, proposal)).toBe("proposed");
  });

  it("is the end of its bot", async () => {
    const { store, host } = boot(), at = chat(store), other = chat(store);
    const id = await approved(host, at, task("a")), kept = await approved(host, other, task("b"));
    store.deleteBot(at.botId);
    await wait();
    expect(live.get("a")!.run.signal.aborted).toBe(true);
    expect([phase(host, id), phase(host, kept)]).toEqual(["delivered", "running"]);
  });

  it("is the person's Stop of the chat or the bot, which leaves a proposal to decide on", async () => {
    const { store, host } = boot(), at = chat(store);
    const { id: proposal } = propose(at, [task("p")]);
    await approved(host, at, task("a"));
    host.stopChat("another");
    expect(live.get("a")!.run.signal.aborted).toBe(false);
    host.stopChat(at.threadId);
    expect(live.get("a")!.run.signal.aborted).toBe(true);
    await wait();
    expect(said(store, at.threadId)[0]).toContain("**Task a**: was stopped");
    await approved(host, at, task("b"));
    host.stopBot(at.botId);
    expect(live.get("b")!.run.signal.aborted).toBe(true);
    expect(phase(host, proposal)).toBe("proposed");
  });

  it("is the Trash, which also ends proposals", async () => {
    const { store, host } = boot(), at = chat(store);
    const id = await approved(host, at, task("a")), { id: proposal } = propose(at, [task("p")]);
    store.trashTasks(at.botId, [at.threadId]);
    expect(live.get("a")!.run.signal.aborted).toBe(true);
    expect(phase(host, proposal)).toBe("withdrawn");
    await wait();
    expect(phase(host, id)).toBe("delivered");
  });

  it("is the end of an AI provider's connection, for the tasks that use it", async () => {
    const { store, host } = boot(), at = chat(store);
    await approved(host, at, task("a"), task("b", { selection: { instanceId: "other", model: "m" } }));
    host.stopInstances(["other"]);
    expect([live.get("a")!.run.signal.aborted, live.get("b")!.run.signal.aborted]).toEqual([false, true]);
  });

  it("is a pause of the bot: nothing is approved until it is over", async () => {
    let paused = true;
    const { store, host } = boot({ paused: () => paused }), at = chat(store);
    const { id, digest } = propose(at, [task("a")]);
    expect(await host.approve(id, digest, asked(ADA))).toEqual({ ok: false, reason: "held" });
    paused = false;
    expect(await host.approve(id, digest, asked(ADA))).toEqual({ ok: true, duplicate: false });
  });

  it("is the shutdown, after which a failure of a run counts as cut", async () => {
    const { store, host } = boot(), at = chat(store);
    const id = await approved(host, at, task("a"));
    host.close();
    live.get("a")!.end({ ok: false, outcome: "provider_error", text: "engine stopped" });
    await wait();
    expect(phase(host, id)).toBe("running");
  });
});

it("puts no raw error of this server in the chat", async () => {
  const { store, host } = boot({ run: async () => { throw new Error("ENOENT: /private/place"); } }), at = chat(store);
  await approved(host, at, task("a"));
  await wait();
  expect(said(store, at.threadId)[0]).toContain("did not finish (Something went wrong on this server.)");
});

it("removes the engines' logs of tasks that a crash cut, and no other log", async () => {
  mkdirSync(NATIVE_DIR, { recursive: true });
  const [cut, other] = ["subagent-task-1-a", "chat"].map((name) => join(NATIVE_DIR, `${name}.ndjson`));
  for (const file of [cut!, other!]) writeFileSync(file, "{}");
  boot();
  expect([existsSync(cut!), existsSync(other!)]).toEqual([false, true]);
});

describe("the timer", () => {
  it("looks at a deadline soon after an approval, not after the idle hour", async () => {
    const { store, host } = boot(), at = chat(store);
    await wait(60_000);
    const { id, digest } = propose(at, [task("a")], 30_000);
    expect(await host.approve(id, digest, asked(ADA))).toMatchObject({ ok: true });
    await wait(45_000);
    expect(live.get("a")!.run.signal.aborted).toBe(true);
    expect(phase(host, id)).toBe("delivered");
  });

  it("starts nothing before the server is ready, whatever chat is deleted meanwhile", async () => {
    const first = boot(), at = chat(first.store);
    await approved(first.host, at, task("a"));
    crash();
    live.clear();
    const { store, host } = boot({}, false), other = chat(store);
    store.deleteTask(other.botId, other.threadId);
    expect(live.size).toBe(0);
    host.start();
    await wait();
    expect(live.size).toBe(1);
  });

  it("goes on after a restart by itself", async () => {
    const first = boot(), at = chat(first.store);
    await approved(first.host, at, task("a"));
    crash();
    live.clear();
    boot();
    await wait();
    expect(live.get("a")!.run.start).toBe(2);
  });
});

it("tells the person once that a group cannot be read, over restarts too", async () => {
  const first = boot(), at = chat(first.store);
  await approved(first.host, at, task("a"));
  crash();
  sql("UPDATE subagent_groups SET json = json_set(json, '$.version', 2)");
  boot();
  await wait();
  crash();
  const { store } = boot();
  await wait();
  expect(said(store, at.threadId)).toEqual(["This version of Seira can't read a group of helper tasks from this chat, so those tasks don't go on."]);
});

it("removes the stored files of a group once it is over", async () => {
  const { store, host } = boot(), at = chat(store);
  await wait();
  const id = await approved(host, at, task("a"));
  for (const name of [id, randomUUID()]) mkdirSync(join(FILES, name), { recursive: true });
  live.get("a")!.end({ ok: true, text: "Done." });
  await wait();
  expect(readdirSync(FILES)).toEqual([]);
});

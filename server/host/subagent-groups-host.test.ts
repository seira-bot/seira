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
import type { PlannedTask } from "../subagent-groups/plan.ts";
import type { TaskRun, TaskRunResult } from "../subagent-groups/scheduler.ts";
import { createGroupWorkspaces } from "../subagent-groups/workspaces.ts";
import { createSubagentGroupsHost, type SubagentGroupsHost, type SubagentGroupsHostDeps } from "./subagent-groups-host.ts";

const task = (id: string, more: Partial<PlannedTask> = {}): PlannedTask => ({
  id, title: `Task ${id}`, instructions: "Look.", job: "research", access: "none", writes: [], after: [],
  selection: { instanceId: "claude", model: "opus" }, approvalMode: "ask", skipped: [], ...more,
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
    groups: runtime.groups, store, onChange: (listener) => { off = store.onChange(listener); }, registry: { get: () => null },
    current: async () => null, folder: () => DATA_DIR, held: () => false, paused: () => false, approver: (auth) => (auth.kind === "session" ? auth.session.id : null), language: () => "en", log: () => {},
    workspaces: createGroupWorkspaces({ storeDir: FILES, workspacesDir: join(DATA_DIR, "group-spaces"), dataDir: DATA_DIR, box: { view: () => null } }),
    spending: { start: () => ({ ok: true, count: () => {} }) }, notice: { route: (notification) => notification, announce: (notification) => { announced.push(notification); } },
    run: (run) => new Promise((end) => { live.set(run.task.id, { run, end }); }), ...over,
  });
  open.push({ runtime, host, off: () => off() });
  if (start) host.start();
  return { store, host, runtime };
}
/** The process ends without a word. */
function crash() { const { runtime, host, off } = open.pop()!; off(); host.stop(); runtime.close(); }
const wait = (ms = 300) => vi.advanceTimersByTimeAsync(ms);
const phase = (host: SubagentGroupsHost, id: string) => { const group = host.get(id); return group && group !== "unreadable" ? group.phase : group; };
const sql = (text: string) => { const db = new DatabaseSync(RUNTIME); try { db.exec(text); } finally { db.close(); } };

function chat(store: Store) {
  const bot = store.createBot({ name: "Scout" });
  const { threadId } = store.createTask(bot.id, "Launch", false)!;
  return { botId: bot.id, threadId };
}
function approved(host: SubagentGroupsHost, at: { botId: string; threadId: string }, ...tasks: PlannedTask[]) {
  const { id, digest } = host.propose(at, tasks);
  expect(host.approve(id, digest, asked(ADA))).toEqual({ ok: true, duplicate: false });
  return id;
}
const said = (store: Store, threadId: string) => store.messagesFor(threadId).filter((message) => message.role === "bot" && message.kind === "text").map((message) => message.text);

describe("the result of a subagent group", () => {
  it("is one message of the bot, in the order of the plan, with why a task has no result", async () => {
    const { store, host } = boot(), at = chat(store);
    const id = approved(host, at, task("a"), task("b"), task("c", { after: ["b"] }));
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
    const id = approved(first.host, at, task("a"));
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
    const id = approved(host, at, task("a"));
    const { id: proposal } = host.propose(at, [task("p")]);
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
    approved(first.host, at, task("a"));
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
    const id = approved(first.host, at, task("a"));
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
    approved(host, muted, task("a"));
    live.get("a")!.end({ ok: true, text: "Quiet." });
    await wait();
    approved(host, at, task("b"));
    host.stopChat(at.threadId);
    live.get("b")!.end({ ok: false, outcome: "provider_error", text: "Stopped." });
    await wait();
    seen = false;
    approved(host, at, task("c"));
    live.get("c")!.end({ ok: true, text: "Hidden." });
    await wait();
    expect([said(store, muted.threadId).length, said(store, at.threadId).length]).toEqual([1, 2]);
    expect(announced).toEqual([]);
    expect([...listed(at.threadId), ...listed(muted.threadId)]).toEqual([]);
  });
});

describe("an approval", () => {
  it("counts only from the person whose chat it is, and names them", () => {
    const { store, host } = boot(), at = chat(store), { id, digest } = host.propose(at, [task("a")]);
    expect(host.approve(id, digest, { kind: "loopback", scopes: [] })).toEqual({ ok: false, reason: "not_yours" });
    expect(phase(host, id)).toBe("proposed");
    expect(live.size).toBe(0);
    expect(host.approve(id, digest, asked(ADA))).toEqual({ ok: true, duplicate: false });
    expect(host.get(id)).toMatchObject({ approvedBy: ADA });
    expect(host.approve("nothing", digest, asked(ADA))).toEqual({ ok: false, reason: "unknown" });
  });
});

describe("what ends a group from outside", () => {
  it("is a Stop only of the groups whose approver may be stopped", () => {
    const { store, host } = boot(), at = chat(store);
    approved(host, at, task("a"));
    const { id, digest } = host.propose(at, [task("b")]);
    host.approve(id, digest, asked(BO));
    expect(host.stopChat(at.threadId, () => false)).toBe(false);
    expect(host.stopChat(at.threadId, (approver) => approver === BO)).toBe(true);
    expect([live.get("a")!.run.signal.aborted, live.get("b")!.run.signal.aborted]).toEqual([false, true]);
    expect(host.approversIn(at.threadId)).toEqual([ADA]);
  });

  it("is that its approver left, in whichever chat, which leaves proposals", () => {
    const { store, host } = boot(), at = chat(store), other = chat(store);
    approved(host, at, task("a"));
    approved(host, other, task("b"));
    const { id, digest } = host.propose(at, [task("c")]), { id: proposal } = host.propose(at, [task("p")]);
    host.approve(id, digest, asked(BO));
    host.stopApprover(ADA);
    expect(["a", "b", "c"].map((name) => live.get(name)!.run.signal.aborted)).toEqual([true, true, false]);
    expect(phase(host, proposal)).toBe("proposed");
  });

  it("is the end of its bot", async () => {
    const { store, host } = boot(), at = chat(store), other = chat(store);
    const id = approved(host, at, task("a")), kept = approved(host, other, task("b"));
    store.deleteBot(at.botId);
    await wait();
    expect(live.get("a")!.run.signal.aborted).toBe(true);
    expect([phase(host, id), phase(host, kept)]).toEqual(["delivered", "running"]);
  });

  it("is the person's Stop of the chat or the bot, which leaves a proposal to decide on", async () => {
    const { store, host } = boot(), at = chat(store);
    const { id: proposal } = host.propose(at, [task("p")]);
    approved(host, at, task("a"));
    host.stopChat("another");
    expect(live.get("a")!.run.signal.aborted).toBe(false);
    host.stopChat(at.threadId);
    expect(live.get("a")!.run.signal.aborted).toBe(true);
    await wait();
    expect(said(store, at.threadId)[0]).toContain("**Task a**: was stopped");
    approved(host, at, task("b"));
    host.stopBot(at.botId);
    expect(live.get("b")!.run.signal.aborted).toBe(true);
    expect(phase(host, proposal)).toBe("proposed");
  });

  it("is the Trash, which also ends proposals", async () => {
    const { store, host } = boot(), at = chat(store);
    const id = approved(host, at, task("a")), { id: proposal } = host.propose(at, [task("p")]);
    store.trashTasks(at.botId, [at.threadId]);
    expect(live.get("a")!.run.signal.aborted).toBe(true);
    expect(phase(host, proposal)).toBe("withdrawn");
    await wait();
    expect(phase(host, id)).toBe("delivered");
  });

  it("is the end of an AI provider's connection, for the tasks that use it", () => {
    const { store, host } = boot(), at = chat(store);
    approved(host, at, task("a"), task("b", { selection: { instanceId: "other", model: "m" } }));
    host.stopInstances(["other"]);
    expect([live.get("a")!.run.signal.aborted, live.get("b")!.run.signal.aborted]).toEqual([false, true]);
  });

  it("is a pause of the bot: nothing is approved until it is over", () => {
    let paused = true;
    const { store, host } = boot({ paused: () => paused }), at = chat(store);
    const { id, digest } = host.propose(at, [task("a")]);
    expect(host.approve(id, digest, asked(ADA))).toEqual({ ok: false, reason: "held" });
    paused = false;
    expect(host.approve(id, digest, asked(ADA))).toEqual({ ok: true, duplicate: false });
  });

  it("is the shutdown, after which a failure of a run counts as cut", async () => {
    const { store, host } = boot(), at = chat(store);
    const id = approved(host, at, task("a"));
    host.close();
    live.get("a")!.end({ ok: false, outcome: "provider_error", text: "engine stopped" });
    await wait();
    expect(phase(host, id)).toBe("running");
  });
});

it("puts no raw error of this server in the chat", async () => {
  const { store, host } = boot({ run: async () => { throw new Error("ENOENT: /private/place"); } }), at = chat(store);
  approved(host, at, task("a"));
  await wait();
  expect(said(store, at.threadId)[0]).toContain("did not finish (Something went wrong on this server.)");
});

it("removes the engines' logs of tasks that a crash cut, and no other log", () => {
  mkdirSync(NATIVE_DIR, { recursive: true });
  const [cut, other] = ["subagent-task-1-a", "chat"].map((name) => join(NATIVE_DIR, `${name}.ndjson`));
  for (const file of [cut!, other!]) writeFileSync(file, "{}");
  boot();
  expect([existsSync(cut!), existsSync(other!)]).toEqual([false, true]);
});

describe("the timer", () => {
  it("looks at a deadline soon after an approval, not after the idle hour", async () => {
    const { store, host } = boot({ limits: { taskMs: 30_000 } }), at = chat(store);
    await wait(60_000);
    const id = approved(host, at, task("a"));
    await wait(45_000);
    expect(live.get("a")!.run.signal.aborted).toBe(true);
    expect(phase(host, id)).toBe("delivered");
  });

  it("starts nothing before the server is ready, whatever chat is deleted meanwhile", async () => {
    const first = boot(), at = chat(first.store);
    approved(first.host, at, task("a"));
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
    approved(first.host, at, task("a"));
    crash();
    live.clear();
    boot();
    await wait();
    expect(live.get("a")!.run.start).toBe(2);
  });
});

it("tells the person once that a group cannot be read, over restarts too", async () => {
  const first = boot(), at = chat(first.store);
  approved(first.host, at, task("a"));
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
  const id = approved(host, at, task("a"));
  for (const name of [id, randomUUID()]) mkdirSync(join(FILES, name), { recursive: true });
  live.get("a")!.end({ ok: true, text: "Done." });
  await wait();
  expect(readdirSync(FILES)).toEqual([]);
});

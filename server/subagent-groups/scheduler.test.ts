import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { openRuntimeStore, type RuntimeStore } from "../runtime/store.ts";
import { FakeClock } from "../runtime/testing/fake-clock.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import type { PlannedTask } from "./plan.ts";
import { createGroupScheduler, DEFAULT_GROUP_LIMITS, MAX_TASK_MESSAGES, type GroupLimits, type GroupResult, type GroupScheduler, type HeardAnswer, type TaskRun, type TaskRunResult } from "./scheduler.ts";
import { planDigest, stopRestoredGroups, type SubagentGroup } from "./store.ts";
import { BINDING } from "../testing/provider-binding.ts";

const CHAT = { botId: "chief", threadId: "chat" };
const ADA = "p_ada", BO = "p_bo";
const MINUTE = 60_000;

const reader = (id: string, after: string[] = []): PlannedTask => ({
  id, title: `Task ${id}`, instructions: "Look.", job: "research", access: "read", writes: [], after,
  selection: { instanceId: "claude", model: "opus" }, approvalMode: "ask", provider: BINDING, skipped: [],
});
const writer = (id: string, after: string[] = []): PlannedTask => ({ ...reader(id, after), job: "write", access: "write", writes: [id] });

const quiet = { unreadable: async () => "told" as const, clean: async () => {} };
const settled = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); };

const FULL = "CREATE TRIGGER full BEFORE UPDATE ON subagent_groups BEGIN SELECT RAISE(ABORT, 'disk full'); END";

type LiveRun = TaskRun & { end(result: TaskRunResult): Promise<void> };

/** One server process: its scheduler, the runs it started and the results it delivered. */
class Process {
  readonly started: string[] = [];
  readonly live = new Map<string, LiveRun>();
  readonly delivered: GroupResult[] = [];
  readonly log: string[] = [];
  deliverError: Error | null = null;
  readonly told: string[] = [];
  tellError: Error | null = null;
  chatGone = false;
  cleanError: Error | null = null;
  readonly cleaned: string[][] = [];
  held = false;
  readonly store: RuntimeStore;
  readonly scheduler: GroupScheduler;

  constructor(path: string, clock: FakeClock, limits: Partial<GroupLimits> = {}) {
    this.store = openRuntimeStore(path);
    this.scheduler = createGroupScheduler({
      store: this.store.groups, limits, held: () => this.held, now: () => clock.now(), log: (line) => this.log.push(line),
      runner: {
        run: (run) => new Promise((resolve) => {
          this.started.push(run.task.id);
          this.live.set(run.task.id, { ...run, end: (result) => { this.live.delete(run.task.id); resolve(result); return settled(); } });
        }),
        deliver: async (result) => {
          this.delivered.push(result);
          if (this.deliverError) throw this.deliverError;
        },
        unreadable: async (id, threadId) => {
          this.told.push(`${id} in ${threadId}`);
          if (this.tellError) throw this.tellError;
          return this.chatGone ? "gone" : "told";
        },
        clean: async (keep) => { this.cleaned.push([...keep]); if (this.cleanError) throw this.cleanError; },
      },
    });
  }

  approved(...tasks: PlannedTask[]): string {
    const { id, digest } = this.scheduler.propose(CHAT, tasks);
    expect(this.scheduler.approve(id, digest, ADA)).toEqual({ ok: true, duplicate: false });
    return id;
  }
  finish(id: string, text = `${id} says`) { return this.live.get(id)!.end({ ok: true, text }); }
  fail(id: string, text = "it broke") { return this.live.get(id)!.end({ ok: false, outcome: "provider_error", text }); }
  group(id: string): SubagentGroup {
    const group = this.scheduler.get(id);
    if (!group || group === "unreadable") throw new Error(`group ${id}: ${group}`);
    return group;
  }
  statuses(id: string) { return Object.fromEntries(this.group(id).tasks.map((task) => [task.plan.id, task.outcome ? `${task.status}/${task.outcome}` : task.status])); }
}

const directories: string[] = [];
const processes: Process[] = [];
afterEach(() => {
  for (const one of processes.splice(0)) one.store.close();
  for (const directory of directories.splice(0)) removeTempDir(directory);
});

function world(limits: Partial<GroupLimits> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "seira-groups-"));
  directories.push(directory);
  const path = join(directory, "runtime.db"), clock = new FakeClock();
  const boot = () => { const one = new Process(path, clock, limits); processes.push(one); return one; };
  /** The process is gone without a word: what it stored is all that is left. */
  const crash = () => { processes.pop()!.store.close(); const next = boot(); next.scheduler.tick(); return next; };
  const edit = (sql: string) => { const db = new DatabaseSync(path); try { db.exec(sql); } finally { db.close(); } };
  return { path, clock, boot, crash, edit };
}

describe("approving a group", () => {
  it("starts nothing for a proposal, and admits it once however often it is approved", async () => {
    const { boot, crash } = world();
    let server = boot();
    const { id, digest } = server.scheduler.propose(CHAT, [reader("a")]);
    server.scheduler.tick();
    expect(server.started).toEqual([]);
    const answers = await Promise.all([1, 2, 3].map(async () => server.scheduler.approve(id, digest, ADA)));
    expect(answers.map((answer) => answer.ok && answer.duplicate)).toEqual([false, true, true]);
    expect(server.started).toEqual(["a"]);
    await server.finish("a");
    expect(server.scheduler.approve(id, digest, ADA)).toEqual({ ok: true, duplicate: true });
    server = crash();
    expect(server.scheduler.approve(id, digest, ADA)).toEqual({ ok: true, duplicate: true });
    expect(server.started).toEqual([]);
    expect(server.delivered).toEqual([]);
  });

  it("keeps a proposal over a restart without starting it", () => {
    const { boot, crash } = world();
    const { id, digest } = boot().scheduler.propose(CHAT, [reader("a")]);
    const server = crash();
    expect(server.started).toEqual([]);
    expect(server.scheduler.approve(id, digest, ADA)).toEqual({ ok: true, duplicate: false });
    expect(server.started).toEqual(["a"]);
  });

  it("covers only the plan that was shown", () => {
    const server = world().boot();
    const shown = server.scheduler.propose(CHAT, [writer("a")]);
    const other = server.scheduler.propose(CHAT, [{ ...writer("a"), approvalMode: "full" }]);
    expect(server.scheduler.approve(other.id, shown.digest, ADA)).toEqual({ ok: false, reason: "plan_changed" });
    expect(server.scheduler.approve("nothing", shown.digest, ADA)).toEqual({ ok: false, reason: "unknown" });
    expect(server.started).toEqual([]);
  });

  it("refuses a withdrawn proposal and delivers nothing for it", async () => {
    const { boot, crash } = world();
    const first = boot();
    const { id, digest } = first.scheduler.propose(CHAT, [reader("a")]);
    expect(first.scheduler.cancel(id, "a")).toBe(false);
    expect(first.scheduler.cancel(id)).toBe(true);
    const server = crash();
    expect(server.scheduler.approve(id, digest, ADA)).toEqual({ ok: false, reason: "withdrawn" });
    await settled();
    expect([server.started, server.delivered]).toEqual([[], []]);
  });
});

describe("order and capacity", () => {
  it("starts a dependent only once all it waits for completed, with their results in plan order", async () => {
    const server = world().boot();
    server.approved(reader("review", ["api", "form"]), writer("api"), writer("form"));
    expect(server.started).toEqual(["api", "form"]);
    await server.finish("form");
    expect(server.started).toEqual(["api", "form"]);
    await server.finish("api");
    expect(server.started).toEqual(["api", "form", "review"]);
    expect(server.live.get("review")!.prerequisites).toEqual([
      { id: "api", title: "Task api", status: "completed", outcome: "done", text: "api says" },
      { id: "form", title: "Task form", status: "completed", outcome: "done", text: "form says" },
    ]);
    expect(server.live.get("review")!.writers).toEqual(["api", "form"]);
  });

  it("tells a task which of those it waited for are writers", async () => {
    const server = world().boot();
    server.approved(reader("review", ["look", "api"]), reader("look"), writer("api"));
    await server.finish("look");
    await server.finish("api");
    expect(server.live.get("review")!.prerequisites.map(({ id }) => id)).toEqual(["look", "api"]);
    expect(server.live.get("review")!.writers).toEqual(["api"]);
  });

  it("holds each group and the whole server to their limits", async () => {
    const server = world({ group: 2, server: 3 }).boot();
    server.approved(reader("a1"), reader("a2"), reader("a3"));
    server.approved(reader("b1"), reader("b2"));
    expect(server.started).toEqual(["a1", "a2", "b1"]);
    await server.finish("b1");
    expect(server.started).toEqual(["a1", "a2", "b1", "b2"]);
    await server.finish("a1");
    expect(server.started).toEqual(["a1", "a2", "b1", "b2", "a3"]);
  });

  it("keeps the slot of a cancelled run until its engine stopped", async () => {
    const server = world({ server: 1 }).boot();
    const first = server.approved(writer("a"));
    server.approved(reader("b"));
    const run = server.live.get("a")!;
    expect(server.scheduler.cancel(first)).toBe(true);
    expect(run.signal.aborted).toBe(true);
    expect(server.started).toEqual(["a"]);
    await server.fail("a", "aborted");
    expect(server.started).toEqual(["a", "b"]);
  });

  it("does not lose work to a runner that throws or calls back while it starts", async () => {
    const clock = new FakeClock(), store = openRuntimeStore(":memory:");
    const delivered: GroupResult[] = [];
    let id = "";
    const scheduler: GroupScheduler = createGroupScheduler({ store: store.groups, now: () => clock.now(), runner: {
      run: ({ task }) => {
        if (task.id === "a") throw new Error("no engine");
        scheduler.cancel(id, "c");
        return Promise.resolve({ ok: true, text: "fine" });
      },
      deliver: async (result) => { delivered.push(result); }, ...quiet,
    } });
    const group = scheduler.propose(CHAT, [reader("a"), reader("b"), reader("c")]);
    id = group.id;
    scheduler.approve(id, group.digest, ADA);
    await settled();
    expect(delivered[0]!.tasks.map(({ status, text }) => [status, text])).toEqual([["failed", "Something went wrong on this server."], ["completed", "fine"], ["cancelled", undefined]]);
    store.close();
  });
});

describe("a failure", () => {
  it("skips only what depended on it, however far down, and the rest goes on", async () => {
    const server = world().boot();
    const id = server.approved(reader("last", ["review"]), writer("form"), reader("review", ["api", "form"]), writer("api"), reader("notes", ["api"]));
    await server.fail("form");
    expect(server.statuses(id)).toEqual({ last: "skipped", form: "failed/provider_error", review: "skipped", api: "running", notes: "queued" });
    expect(server.live.get("api")!.signal.aborted).toBe(false);
    expect(server.delivered).toEqual([]);
    await server.finish("api");
    await server.finish("notes");
    expect(server.delivered[0]!.tasks).toEqual([
      { id: "last", title: "Task last", status: "skipped", skippedFor: "review" },
      { id: "form", title: "Task form", status: "failed", outcome: "provider_error", text: "it broke" },
      { id: "review", title: "Task review", status: "skipped", skippedFor: "form" },
      { id: "api", title: "Task api", status: "completed", outcome: "done", text: "api says" },
      { id: "notes", title: "Task notes", status: "completed", outcome: "done", text: "notes says" },
    ]);
  });
});

describe("stopping", () => {
  it("ends running and waiting tasks for good: neither a late answer nor a restart brings one back", async () => {
    const { boot, crash } = world({ group: 1 });
    let server = boot();
    const id = server.approved(writer("a"), reader("b"), reader("c", ["a"]));
    server.scheduler.cancel(id);
    const ended = { a: "cancelled/stopped", b: "cancelled/stopped", c: "cancelled/stopped" };
    expect(server.statuses(id)).toEqual(ended);
    await server.finish("a", "too late");
    expect(server.statuses(id)).toEqual(ended);
    expect(server.group(id).tasks[0]!.text).toBeUndefined();
    expect(server.scheduler.cancel(id)).toBe(false);
    server = crash();
    expect(server.statuses(id)).toEqual(ended);
    expect(server.started).toEqual([]);
  });

  it("holds when the process ends right after the stop", () => {
    const { boot, crash } = world();
    const first = boot();
    const id = first.approved(reader("a"));
    first.scheduler.cancel(id);
    const server = crash();
    expect(server.statuses(id)).toEqual({ a: "cancelled/stopped" });
    expect(server.started).toEqual([]);
  });

  it("of one task skips its dependents and leaves the others alone", () => {
    const server = world().boot();
    const id = server.approved(writer("a"), reader("b", ["a"]), reader("c"));
    const run = server.live.get("a")!;
    expect(server.scheduler.cancel(id, "a")).toBe(true);
    expect(server.scheduler.cancel(id, "zzz")).toBe(false);
    expect(run.signal.aborted).toBe(true);
    expect(server.live.get("c")!.signal.aborted).toBe(false);
    expect(server.statuses(id)).toEqual({ a: "cancelled/stopped", b: "skipped", c: "running" });
  });
});

describe("stopping on a full disk", () => {
  it("stops the run at once, and stores the stop before anything else of the group", async () => {
    const { boot, edit } = world({ group: 1 });
    const server = boot();
    const id = server.approved(writer("a"), reader("b"), reader("c", ["a"]));
    edit(FULL);
    expect(server.scheduler.cancel(id)).toBe(true);
    expect(server.live.get("a")!.signal.aborted).toBe(true);
    await server.fail("a", "aborted");
    expect(server.started).toEqual(["a"]);
    expect(server.statuses(id)).toEqual({ a: "running", b: "queued", c: "queued" });
    edit("DROP TRIGGER full");
    server.scheduler.tick();
    await settled();
    expect(server.started).toEqual(["a"]);
    expect(server.statuses(id)).toEqual({ a: "cancelled/stopped", b: "cancelled/stopped", c: "cancelled/stopped" });
    expect(server.delivered).toHaveLength(1);
  });

  it("keeps a result that came before the stop", async () => {
    const { boot, edit } = world();
    const server = boot();
    const id = server.approved(reader("a"), reader("b"));
    edit(FULL);
    await server.finish("a");
    server.scheduler.cancel(id);
    edit("DROP TRIGGER full");
    server.scheduler.tick();
    expect(server.statuses(id)).toEqual({ a: "completed/done", b: "cancelled/stopped" });
  });

  it("ends a run at its deadline too, and no other", async () => {
    const { boot, edit, clock } = world({ taskMs: MINUTE });
    const server = boot();
    const id = server.approved(reader("a")), other = server.approved(reader("c"));
    edit(`UPDATE subagent_groups SET json = json_set(json, '$.tasks[0].deadlineAt', ${clock.now() + 10 * MINUTE}) WHERE id = '${other}'`);
    edit(FULL);
    clock.advance(2 * MINUTE);
    server.scheduler.tick();
    expect([server.live.get("a")!.signal.aborted, server.live.get("c")!.signal.aborted]).toEqual([true, false]);
    await server.finish("a", "too late");
    edit("DROP TRIGGER full");
    server.scheduler.tick();
    expect(server.statuses(id)).toEqual({ a: "failed/expired" });
  });

  it("stops one task, not the others, and takes a late answer of it for stopped", async () => {
    const { boot, edit } = world();
    const server = boot();
    const id = server.approved(reader("a"), reader("b"));
    edit(FULL);
    expect(server.scheduler.cancel(id, "a")).toBe(true);
    expect([server.live.get("a")!.signal.aborted, server.live.get("b")!.signal.aborted]).toEqual([true, false]);
    edit("DROP TRIGGER full");
    await server.finish("a", "too late");
    expect(server.statuses(id)).toEqual({ a: "cancelled/stopped", b: "running" });
  });
});

describe("stopping while another connection writes", () => {
  it("stops the run at once, and stores the stop once it can", async () => {
    const { boot, path } = world();
    const server = boot();
    const id = server.approved(reader("a"));
    const other = new DatabaseSync(path);
    try {
      other.exec("BEGIN IMMEDIATE");
      expect(server.scheduler.cancel(id)).toBe(true);
      expect(server.live.get("a")!.signal.aborted).toBe(true);
      other.exec("ROLLBACK");
    } finally { other.close(); }
    server.scheduler.tick();
    expect(server.statuses(id)).toEqual({ a: "cancelled/stopped" });
  }, 20_000);
});

describe("stopping by chat", () => {
  it("ends the running groups of that chat alone, and its proposals only when asked", async () => {
    const server = world().boot();
    const id = server.approved(reader("a"));
    const { id: proposal } = server.scheduler.propose(CHAT, [reader("p")]);
    server.scheduler.cancelGroups(({ chat: { threadId } }) => threadId === "another", { gone: true });
    expect(server.statuses(id)).toEqual({ a: "running" });
    server.scheduler.cancelGroups(({ chat: { threadId } }) => threadId === CHAT.threadId);
    expect(server.statuses(id)).toEqual({ a: "cancelled/stopped" });
    expect(server.group(proposal).phase).toBe("proposed");
    server.scheduler.cancelGroups(({ chat: { botId } }) => botId === CHAT.botId, { gone: true });
    expect(server.group(proposal).phase).toBe("withdrawn");
  });
});

describe("who approved a group", () => {
  it("is the first person who did, over a restart too, and nobody for a proposal", () => {
    const { boot, crash } = world();
    let server = boot();
    const { id, digest } = server.scheduler.propose(CHAT, [reader("a")]);
    expect([server.group(id).approvedBy, server.scheduler.approversIn(CHAT.threadId)]).toEqual([undefined, []]);
    server.scheduler.approve(id, digest, ADA);
    server.scheduler.approve(id, digest, BO);
    server = crash();
    expect([server.group(id).approvedBy, server.scheduler.approversIn(CHAT.threadId)]).toEqual([ADA, [ADA]]);
    server.scheduler.cancel(id);
    expect(server.scheduler.approversIn(CHAT.threadId)).toEqual([]);
  });

  it("is on every running group: one without it does not run", () => {
    const { boot, crash, edit } = world();
    const id = boot().approved(reader("a"));
    edit("UPDATE subagent_groups SET json = json_remove(json, '$.approvedBy')");
    const server = crash();
    expect(server.scheduler.get(id)).toBe("unreadable");
    expect(server.started).toEqual([]);
  });
});

describe("ending every group", () => {
  it("ends what runs, every proposal, and one that only a later version can read", () => {
    const { boot, crash, edit } = world();
    const first = boot(), other = first.approved(reader("x"));
    edit(`UPDATE subagent_groups SET json = json_set(json, '$.version', 2) WHERE id = '${other}'`);
    const id = first.approved(reader("a")), { id: proposal, digest } = first.scheduler.propose(CHAT, [reader("p")]);
    const { signal } = first.live.get("a")!;
    first.scheduler.endAll();
    expect(signal.aborted).toBe(true);
    expect([first.statuses(id), first.group(proposal).phase]).toEqual([{ a: "cancelled/stopped" }, "withdrawn"]);
    edit(`UPDATE subagent_groups SET json = json_set(json, '$.version', 1) WHERE id = '${other}'`);
    const server = crash();
    expect(server.started).toEqual([]);
    expect(server.scheduler.get(other)).toBe("unreadable");
    expect(server.scheduler.approve(proposal, digest, BO)).toEqual({ ok: false, reason: "withdrawn" });
  });

  it("says so when that could not be stored, and the runs stop all the same", () => {
    const { boot, edit } = world(), server = boot(), id = server.approved(reader("a"));
    const { signal } = server.live.get("a")!;
    edit(FULL);
    expect(() => server.scheduler.endAll()).toThrow("1 groups could not be ended");
    expect(signal.aborted).toBe(true);
    edit("DROP TRIGGER full");
    server.scheduler.endAll();
    expect(server.statuses(id)).toEqual({ a: "cancelled/stopped" });
  });
});

describe("stopping by task", () => {
  it("ends those tasks and what waits for them", () => {
    const server = world().boot();
    const id = server.approved(reader("a"), reader("b", ["a"]), reader("c"));
    server.scheduler.cancelTasks((task) => task.id === "a");
    expect(server.live.get("a")!.signal.aborted).toBe(true);
    expect(server.statuses(id)).toEqual({ a: "cancelled/stopped", b: "skipped", c: "running" });
    expect([server.scheduler.approversIn(CHAT.threadId), server.scheduler.approversIn("another")]).toEqual([[ADA], []]);
  });
});

describe("a server that is held", () => {
  it("starts, delivers, tells and removes nothing on a tick", async () => {
    const { boot, crash, edit } = world({ group: 1 });
    const first = boot();
    first.approved(reader("a"), reader("b"));
    const broken = first.approved(reader("c"));
    edit(`UPDATE subagent_groups SET json = '{' WHERE id = '${broken}'`);
    const cleaned = first.cleaned.length;
    first.held = true;
    first.scheduler.cut();
    await first.fail("a", "Stopped.");
    first.scheduler.tick();
    await settled();
    expect([first.started, first.told, first.delivered]).toEqual([["a", "c"], [], []]);
    expect(first.cleaned).toHaveLength(cleaned);
    expect(crash().told).toHaveLength(1);
  });

  it("approves and starts nothing, and runs a reader that it cut again once it is free", async () => {
    const server = world().boot();
    const id = server.approved(reader("a"), writer("w"));
    const { id: other, digest } = server.scheduler.propose(CHAT, [reader("b")]);
    expect(() => server.scheduler.cut()).toThrow("held");
    server.held = true;
    server.scheduler.cut();
    expect([...server.live.values()].map(({ signal }) => signal.aborted)).toEqual([true, true]);
    expect(server.scheduler.approve(other, digest, ADA)).toEqual({ ok: false, reason: "held" });
    await server.fail("a", "Stopped.");
    expect(server.statuses(id)).toEqual({ a: "running", w: "running" });
    expect([server.scheduler.working(), server.scheduler.open()]).toEqual([true, true]);
    server.held = false;
    // The engine of the writer stops only now: that is still the cut, not a failure of its own.
    await server.fail("w", "Stopped.");
    expect(server.statuses(id)).toEqual({ a: "running", w: "failed/interrupted" });
    expect(server.started).toEqual(["a", "w", "a"]);
  });
});

describe("limits", () => {
  it("are those the person approved, whatever this server's are later", () => {
    const { boot, path, clock } = world();
    const first = boot();
    const { id, digest, limits } = first.scheduler.propose(CHAT, [reader("a"), reader("b")]);
    expect(limits).toEqual({ group: 3, taskMs: DEFAULT_GROUP_LIMITS.taskMs, groupMs: DEFAULT_GROUP_LIMITS.groupMs });
    processes.pop()!.store.close();
    const later = new Process(path, clock, { group: 1, taskMs: 1, groupMs: 1 });
    processes.push(later);
    expect(later.scheduler.approve(id, digest, ADA)).toEqual({ ok: true, duplicate: false });
    expect(later.started).toEqual(["a", "b"]);
    expect(later.group(id).deadlineAt).toBe(clock.now() + DEFAULT_GROUP_LIMITS.groupMs);
    expect(later.group(id).tasks[0]!.deadlineAt).toBe(clock.now() + DEFAULT_GROUP_LIMITS.taskMs);
  });

  it("are covered by the digest", () => {
    const { boot, crash, edit } = world();
    const id = boot().scheduler.propose(CHAT, [reader("a")]).id;
    edit("UPDATE subagent_groups SET json = json_set(json, '$.limits.group', 5)");
    expect(crash().scheduler.get(id)).toBe("unreadable");
  });
});

describe("stored files", () => {
  it("are kept while the group is open or an engine of it still runs", async () => {
    const server = world().boot();
    const id = server.approved(reader("a"));
    server.scheduler.cancel(id);
    await settled();
    expect(server.group(id).phase).toBe("delivered");
    expect(server.cleaned.at(-1)).toEqual([id]);
    await server.fail("a", "Stopped.");
    expect(server.cleaned.at(-1)).toEqual([]);
  });

  it("are tried again when they could not be removed, and that is logged once", async () => {
    const server = world().boot();
    server.cleanError = new Error("in use");
    for (let turn = 0; turn < 3; turn += 1) { server.scheduler.tick(); await settled(); }
    expect(server.cleaned).toHaveLength(3);
    expect(server.log).toEqual([expect.stringContaining("in use")]);
    server.cleanError = null;
    for (let turn = 0; turn < 2; turn += 1) { server.scheduler.tick(); await settled(); }
    expect(server.cleaned).toHaveLength(4);
  });

  it("of groups that are over are removed at the next start", async () => {
    const { boot, crash } = world();
    const first = boot();
    first.scheduler.cancel(first.scheduler.propose(CHAT, [reader("p")]).id);
    const id = first.approved(reader("a"));
    expect(crash().cleaned).toEqual([[id]]);
  });
});

describe("deadlines", () => {
  it("ends a task that runs too long, and a result that comes before the next look is late too", async () => {
    const { boot, clock } = world({ taskMs: 10 * MINUTE });
    const server = boot();
    const id = server.approved(writer("a"), reader("b", ["a"]), reader("c"));
    const run = server.live.get("a")!;
    clock.advance(10 * MINUTE);
    await server.finish("c");
    expect(run.signal.aborted).toBe(true);
    expect(server.statuses(id)).toEqual({ a: "failed/expired", b: "skipped", c: "failed/expired" });
    await server.finish("a");
    expect(server.statuses(id).a).toBe("failed/expired");
  });

  it("ends the whole group, tasks that never started included", async () => {
    const { boot, clock } = world({ group: 1, taskMs: 60 * MINUTE, groupMs: 30 * MINUTE });
    const server = boot();
    const id = server.approved(reader("a"), reader("b"));
    clock.advance(30 * MINUTE - 1);
    server.scheduler.tick();
    expect(server.statuses(id)).toEqual({ a: "running", b: "queued" });
    clock.advance(1);
    server.scheduler.tick();
    await settled();
    expect(server.statuses(id)).toEqual({ a: "failed/expired", b: "failed/expired" });
    expect(server.delivered).toHaveLength(1);
  });

  it("counts downtime, and a rerun gets no new deadline", () => {
    const { boot, crash, clock } = world({ taskMs: 10 * MINUTE });
    const id = boot().approved(reader("a"));
    clock.advance(6 * MINUTE);
    let server = crash();
    expect(server.live.get("a")!.start).toBe(2);
    clock.advance(4 * MINUTE);
    server.scheduler.tick();
    expect(server.statuses(id)).toEqual({ a: "failed/expired" });

    const other = server.approved(reader("b"));
    clock.advance(10 * MINUTE);
    server = crash();
    expect(server.started).toEqual([]);
    expect(server.statuses(other)).toEqual({ b: "failed/expired" });
  });
});

describe("a restart", () => {
  it("runs a cut reader once more, never a cut writer, and keeps what was done", async () => {
    const { boot, crash } = world();
    const first = boot();
    const id = first.approved(writer("done"), reader("read", ["done"]), writer("write", ["done"]), reader("check", ["write"]), reader("sum", ["read"]));
    await first.finish("done");
    expect(first.started).toEqual(["done", "read", "write"]);
    let server = crash();
    expect(server.started).toEqual(["read"]);
    expect(server.live.get("read")!.prerequisites.map(({ text }) => text)).toEqual(["done says"]);
    expect(server.statuses(id)).toEqual({ done: "completed/done", read: "running", write: "failed/interrupted", check: "skipped", sum: "queued" });
    server = crash();
    expect(server.started).toEqual([]);
    expect(server.statuses(id)).toEqual({ done: "completed/done", read: "failed/interrupted", write: "failed/interrupted", check: "skipped", sum: "skipped" });
  });

  it("starts cut readers again within the limits", () => {
    const { boot, crash } = world({ server: 2 });
    const first = boot();
    first.approved(reader("a"), reader("b"), reader("c"));
    expect(crash().started).toEqual(["a", "b"]);
  });

  it("after a shutdown treats a run that the shutdown stopped as cut, and keeps one that completed", async () => {
    const { boot, crash } = world();
    const first = boot();
    const id = first.approved(reader("a"), reader("b"), reader("c", ["b"]));
    first.scheduler.close();
    await first.fail("a", "engine stopped");
    await first.finish("b");
    expect(first.started).toEqual(["a", "b"]);
    expect(first.statuses(id)).toEqual({ a: "running", b: "completed/done", c: "queued" });
    expect(crash().started).toEqual(["a", "c"]);
  });

  it("keeps a result it could not store, and starts nothing on it before it is stored", async () => {
    const { boot, edit, clock } = world({ taskMs: MINUTE });
    const server = boot();
    const id = server.approved(writer("a"), reader("b", ["a"]), reader("c"));
    edit(FULL);
    await server.finish("a", "done once");
    server.scheduler.tick();
    expect(server.log.join()).toContain("disk full");
    expect([server.started, server.statuses(id)]).toEqual([["a", "c"], { a: "running", b: "queued", c: "running" }]);
    // It ended in time, whenever that is stored.
    clock.advance(2 * MINUTE);
    edit("DROP TRIGGER full");
    server.scheduler.tick();
    expect(server.started).toEqual(["a", "c", "b"]);
    expect(server.statuses(id)).toEqual({ a: "completed/done", b: "running", c: "failed/expired" });
    expect(server.group(id).tasks[0]!.text).toBe("done once");
  });

  it("stores at the shutdown what it could not store before", async () => {
    const { boot, crash, edit } = world();
    const first = boot();
    const stopped = first.approved(reader("a")), ended = first.approved(reader("b"));
    edit(FULL);
    first.scheduler.cancel(stopped);
    await first.finish("b");
    edit("DROP TRIGGER full");
    first.scheduler.close();
    const second = crash();
    expect(second.started).toEqual([]);
    expect([second.statuses(stopped), second.statuses(ended)]).toEqual([{ a: "cancelled/stopped" }, { b: "completed/done" }]);
  });

  it("starts nothing it could not record first", () => {
    const { boot, edit } = world();
    const server = boot();
    server.approved(reader("a"), reader("b", ["a"]));
    edit(FULL);
    const { id: other, digest } = server.scheduler.propose(CHAT, [reader("c")]);
    expect(() => server.scheduler.approve(other, digest, ADA)).toThrow("disk full");
    expect(server.started).toEqual(["a"]);
    edit("DROP TRIGGER full");
    expect(server.scheduler.approve(other, digest, ADA)).toEqual({ ok: true, duplicate: false });
    expect(server.started).toEqual(["a", "c"]);
  });
});

describe("the result", () => {
  it("comes once, in the proposal's order, whatever order the tasks ended in", async () => {
    const { boot, crash } = world();
    let server = boot();
    const id = server.approved(reader("a"), reader("b"), reader("c"));
    for (const task of ["c", "a", "b"]) await server.finish(task);
    server.scheduler.tick();
    await settled();
    expect(server.delivered.map(({ deliveryId, chat, tasks }) => ({ deliveryId, chat, order: tasks.map((task) => task.id) })))
      .toEqual([{ deliveryId: `subagent-group:${id}`, chat: CHAT, order: ["a", "b", "c"] }]);
    server = crash();
    await settled();
    expect(server.delivered).toEqual([]);
    expect(server.scheduler.pace()).toBe("idle");
  });

  it("is stored before it goes out, and comes again under the same id when a delivery failed or was cut", async () => {
    const { boot, crash } = world();
    let server = boot();
    server.deliverError = new Error("chat is locked");
    const id = server.approved(reader("a"));
    await server.finish("a");
    expect(server.group(id).phase).toBe("done");
    expect(server.scheduler.pace()).toBe("parked");
    server.scheduler.tick();
    await settled();
    expect(server.delivered).toHaveLength(2);
    expect(server.delivered[1]).toEqual(server.delivered[0]);
    const sent = server.delivered[0];
    server = crash();
    await settled();
    expect(server.delivered).toEqual([sent]);
    expect(server.group(id).phase).toBe("delivered");
  });

  it("is not sent twice while one delivery is still under way", async () => {
    const clock = new FakeClock(), store = openRuntimeStore(":memory:");
    let sent = 0, stored = () => {};
    const scheduler = createGroupScheduler({ store: store.groups, now: () => clock.now(), runner: {
      run: async () => ({ ok: true, text: "x".repeat(20_000) }),
      deliver: () => { sent += 1; return new Promise<void>((resolve) => { stored = resolve; }); }, ...quiet,
    } });
    const { id, digest } = scheduler.propose(CHAT, [reader("a")]);
    scheduler.approve(id, digest, ADA);
    await settled();
    scheduler.tick();
    expect(sent).toBe(1);
    stored();
    await settled();
    expect(scheduler.get(id)).toMatchObject({ phase: "delivered", tasks: [{ text: "x".repeat(12_000) }] });
    store.close();
  });
});

describe("stored groups", () => {
  it("never runs a damaged, changed or unknown row, leaves it in place, and goes on with the others", async () => {
    const { path, boot, crash, edit } = world();
    const first = boot();
    const ids = [first.approved(reader("a")), first.approved(reader("b")), first.approved(reader("c")), first.approved(reader("d"))];
    const proposal = first.scheduler.propose(CHAT, [reader("e")]);
    edit(`UPDATE subagent_groups SET json = '{"version":' WHERE id = '${ids[0]}';
      UPDATE subagent_groups SET json = json_set(json, '$.version', 2) WHERE id IN ('${ids[1]}', '${proposal.id}');
      UPDATE subagent_groups SET json = json_set(json, '$.tasks[0].plan.access', 'write') WHERE id = '${ids[2]}'`);
    const server = crash();
    expect(server.started).toEqual(["d"]);
    expect(ids.slice(0, 3).map((id) => server.scheduler.get(id))).toEqual(["unreadable", "unreadable", "unreadable"]);
    expect(server.scheduler.approve(proposal.id, proposal.digest, ADA)).toEqual({ ok: false, reason: "unreadable" });
    expect(server.scheduler.cancel(ids[0]!)).toBe(false);
    server.scheduler.tick();
    expect(server.log).toHaveLength(3);
    expect(server.told).toEqual(ids.slice(0, 3).map((id) => `${id} in ${CHAT.threadId}`));
    await server.finish("d");
    expect(server.delivered.map(({ groupId }) => groupId)).toEqual([ids[3]]);
    const db = new DatabaseSync(path, { readOnly: true });
    expect(db.prepare("SELECT count(*) AS n FROM subagent_groups").get()).toEqual({ n: 5 });
    db.close();
  });

  it("never run a plan that could not have been approved, even one whose digest fits", async () => {
    const { boot, crash, edit } = world();
    const first = boot();
    const plan = reader("a");
    const { after: _after, ...noOrder } = plan;
    const broken = [[noOrder], [plan, plan], [{ ...plan, access: "all" }], [{ ...plan, after: ["b"] }], [reader("a", ["b"]), reader("b", ["a"])],
      [{ ...plan, later: true }], [{ ...plan, approvalMode: "all" }], [{ ...plan, selection: { model: "opus" } }]] as unknown as PlannedTask[][];
    for (const tasks of broken) expect(() => first.scheduler.propose(CHAT, tasks)).toThrow();
    const ids = broken.map((tasks) => {
      const id = first.approved(reader("x"));
      const group = { ...first.group(id), digest: planDigest(tasks, first.group(id).limits), tasks: tasks.map((task) => ({ plan: task, status: "running", starts: 1 })) };
      edit(`UPDATE subagent_groups SET json = '${JSON.stringify(group)}' WHERE id = '${id}'`);
      return id;
    });
    const healthy = first.scheduler.propose(CHAT, [reader("ok")]);
    const server = crash();
    server.scheduler.approve(healthy.id, healthy.digest, ADA);
    expect(server.started).toEqual(["ok"]);
    expect(ids.map((id) => server.scheduler.get(id))).toEqual(broken.map(() => "unreadable"));
  });

  it("do not count as open or done against what their tasks say", () => {
    const { boot, edit } = world();
    const server = boot();
    const [open, done] = [server.approved(reader("a")), server.approved(reader("b"))];
    edit(`UPDATE subagent_groups SET json = json_set(json, '$.tasks[0].status', 'completed') WHERE id = '${open}';
      UPDATE subagent_groups SET phase = 'done', json = json_set(json, '$.phase', 'done') WHERE id = '${done}'`);
    expect([open, done].map((id) => server.scheduler.get(id))).toEqual(["unreadable", "unreadable"]);
  });

  it("tell the person again when that failed", async () => {
    const { boot, edit } = world();
    const server = boot();
    server.approved(reader("a"));
    edit("UPDATE subagent_groups SET json = '{'");
    server.tellError = new Error("chat is locked");
    server.scheduler.tick();
    await settled();
    server.tellError = null;
    server.scheduler.tick();
    await settled();
    server.scheduler.tick();
    expect(server.told).toHaveLength(2);
  });

  it("are over once their chat is gone, and stopped with any other chat", async () => {
    const { boot, edit } = world();
    const server = boot();
    const id = server.approved(reader("a"));
    edit("UPDATE subagent_groups SET json = '{'");
    server.scheduler.cancelGroups(() => false);
    expect(server.live.get("a")!.signal.aborted).toBe(true);
    server.scheduler.tick();
    await settled();
    expect(server.store.groups.openIds()).toEqual([id]);
    server.chatGone = true;
    server.scheduler.cancelGroups(() => false, { gone: true });
    await settled();
    expect(server.store.groups.openIds()).toEqual([]);
    await server.fail("a", "Stopped.");
    expect(server.cleaned.at(-1)).toEqual([]);
  });

  it("have one scheduler", () => {
    const server = world().boot();
    expect(() => createGroupScheduler({ store: server.store.groups, runner: { run: async () => ({ ok: true, text: "" }), deliver: async () => {}, ...quiet } })).toThrow("scheduler already");
  });

  it("stop a run whose row can no longer be read", () => {
    const { boot, edit } = world();
    const server = boot();
    const id = server.approved(writer("a"));
    edit("UPDATE subagent_groups SET json = '{'");
    expect(server.scheduler.cancel(id)).toBe(false);
    expect(server.live.get("a")!.signal.aborted).toBe(true);
  });

  it("do not hold up another group when one cannot be written", () => {
    const { boot, crash, edit } = world();
    const first = boot();
    const stuck = first.approved(reader("a"));
    first.approved(reader("b"));
    edit(`CREATE TRIGGER one BEFORE UPDATE ON subagent_groups WHEN OLD.id = '${stuck}' BEGIN SELECT RAISE(ABORT, 'no'); END`);
    const server = crash();
    expect(server.started).toEqual(["b"]);
    edit("DROP TRIGGER one");
    server.scheduler.tick();
    expect(server.started).toEqual(["b", "a"]);
  });

  it("live in the owner-only runtime database, apart from hand-offs", () => {
    const { path, boot } = world();
    const server = boot();
    server.approved(reader("a"));
    expect(server.store.all()).toEqual([]);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("are removed after a month, except those still open", async () => {
    const { boot, clock } = world({ groupMs: 90 * 24 * 60 * MINUTE, taskMs: 90 * 24 * 60 * MINUTE });
    const server = boot();
    const old = server.scheduler.propose(CHAT, [reader("p")]);
    const done = server.approved(reader("a"));
    await server.finish("a");
    const running = server.approved(reader("b"));
    clock.advance(31 * 24 * 60 * MINUTE);
    server.scheduler.tick();
    expect([old.id, done, running].map((id) => server.scheduler.get(id) !== undefined)).toEqual([false, false, true]);
  });

  it("do not go on in a restored copy of the workspace", async () => {
    const { path, boot, crash, clock } = world({ group: 1 });
    const first = boot();
    const running = first.approved(reader("a"), reader("b", ["a"]), reader("c"));
    const { id: proposed, digest } = first.scheduler.propose(CHAT, [reader("p")]);
    const db = new DatabaseSync(path);
    stopRestoredGroups(db, clock.now());
    db.close();
    const server = crash();
    await settled();
    expect(server.started).toEqual([]);
    expect(server.statuses(running)).toEqual({ a: "failed/interrupted", b: "failed/interrupted", c: "failed/interrupted" });
    expect(server.delivered).toHaveLength(1);
    expect(server.scheduler.approve(proposed, digest, ADA)).toEqual({ ok: false, reason: "withdrawn" });
  });

  it("do not go on in a restored copy even when only a later version can read them", async () => {
    const { path, boot, crash, clock, edit } = world();
    const first = boot();
    const running = first.approved(reader("a"));
    const { id: proposed, digest } = first.scheduler.propose(CHAT, [reader("p")]);
    edit("UPDATE subagent_groups SET json = json_set(json, '$.version', 2)");
    const db = new DatabaseSync(path);
    stopRestoredGroups(db, clock.now());
    db.close();
    edit("UPDATE subagent_groups SET json = json_set(json, '$.version', 1)");
    const server = crash();
    await settled();
    expect([server.started, server.delivered]).toEqual([[], []]);
    expect(server.scheduler.get(running)).toBe("unreadable");
    expect(server.scheduler.approve(proposed, digest, ADA)).toEqual({ ok: false, reason: "unreadable" });
  });
});

describe("a message of the person to a task", () => {
  const yes = () => true;
  /** Lets the run take messages, as the runner does once its turn was sent. */
  const listening = (server: Process, id: string, answer: (text: string) => HeardAnswer | Promise<HeardAnswer> = () => "taken") => {
    const heard: string[] = [];
    server.live.get(id)!.listen!(async (text, may) => { if (!may()) return "not_yours"; heard.push(text); return answer(text); });
    return heard;
  };
  const kept = (server: Process, id: string, task = "a") => server.group(id).tasks.find(({ plan }) => plan.id === task)!.messages?.map(({ text }) => text);

  it("reaches the one task that runs, in order, and is kept with it", async () => {
    const server = world().boot(), id = server.approved(reader("a"), reader("b"), reader("c", ["a"]));
    const a = listening(server, "a", async () => { await settled(); return "taken" as const; }), b = listening(server, "b");
    expect(await Promise.all([server.scheduler.tell(id, "a", "one", yes), server.scheduler.tell(id, "a", "two", yes)])).toEqual(["taken", "taken"]);
    expect([a, b, kept(server, id), kept(server, id, "b")]).toEqual([["one", "two"], [], ["one", "two"], undefined]);
    expect(await server.scheduler.tell(id, "c", "early", yes), "a task that waits").toBe("ended");
    expect(await server.scheduler.tell("none", "a", "x", yes)).toBe("ended");
    const { deadlineAt } = server.group(id).tasks[0]!;
    expect(deadlineAt, "it moves no deadline").toBe(server.group(id).approvedAt! + DEFAULT_GROUP_LIMITS.taskMs);
  });

  it("goes nowhere before the turn was sent, after a stop, on a held server, or for someone who may not any more", async () => {
    const server = world().boot(), id = server.approved(reader("a"), reader("b"));
    expect(await server.scheduler.tell(id, "a", "x", yes)).toBe("not_ready");
    const heard = listening(server, "a"), other = listening(server, "b");
    expect(await server.scheduler.tell(id, "a", "x", () => false)).toBe("not_yours");
    server.held = true;
    expect(await server.scheduler.tell(id, "a", "x", yes)).toBe("held");
    server.held = false;
    server.scheduler.cancel(id, "a");
    expect(await server.scheduler.tell(id, "a", "x", yes)).toBe("ended");
    await server.finish("b");
    expect(await server.scheduler.tell(id, "b", "x", yes)).toBe("ended");
    expect([heard, other, kept(server, id), kept(server, id, "b")]).toEqual([[], [], undefined, undefined]);
  });

  it("is refused when the task ends while it is checked, and is unsure when it ends while the provider takes it", async () => {
    const server = world().boot(), id = server.approved(reader("a"), reader("b"));
    const heard: string[] = [];
    server.live.get("a")!.listen!(async (text, may) => { await server.finish("a"); if (!may()) return "ended"; heard.push(text); return "taken"; });
    expect(await server.scheduler.tell(id, "a", "late", yes)).toBe("ended");
    listening(server, "b", async () => { await server.finish("b"); return "taken" as const; });
    expect(await server.scheduler.tell(id, "b", "late", yes)).toBe("unsure");
    expect([heard, kept(server, id), kept(server, id, "b")]).toEqual([[], undefined, undefined]);
  });

  it("is kept only when the provider took it, and a task takes a limited number", async () => {
    const server = world().boot(), id = server.approved(reader("a"));
    for (const answer of ["not_taken", "unsure", "changed"] as const) { listening(server, "a", () => answer); expect(await server.scheduler.tell(id, "a", answer, yes)).toBe(answer); }
    expect(kept(server, id)).toBeUndefined();
    const heard = listening(server, "a");
    for (let count = 0; count < MAX_TASK_MESSAGES; count += 1) expect(await server.scheduler.tell(id, "a", `m${count}`, yes)).toBe("taken");
    expect(await server.scheduler.tell(id, "a", "more", yes)).toBe("too_many");
    expect(heard).toHaveLength(MAX_TASK_MESSAGES);
  });

  it("comes again with a task that a restart cut", async () => {
    const { boot, crash } = world(), first = boot(), id = first.approved(reader("a"));
    listening(first, "a");
    await first.scheduler.tell(id, "a", "Only the first page.", yes);
    const server = crash();
    expect(server.live.get("a")).toMatchObject({ start: 2, messages: ["Only the first page."] });
  });

  it("is said to be taken when only its note could not be stored", async () => {
    const { boot, edit } = world(), server = boot(), id = server.approved(reader("a"));
    listening(server, "a");
    edit(FULL);
    expect(await server.scheduler.tell(id, "a", "x", yes)).toBe("taken");
    expect(server.log.join()).toContain("was not stored");
    edit("DROP TRIGGER full");
  });
});

it("proposes no longer or wider group than it is told", () => {
  const { scheduler } = world().boot();
  expect(scheduler.propose(CHAT, [reader("a")], { group: 1, taskMs: MINUTE, groupMs: 2 * MINUTE }).limits).toEqual({ group: 1, taskMs: MINUTE, groupMs: 2 * MINUTE });
  const { group, taskMs, groupMs } = DEFAULT_GROUP_LIMITS;
  expect(scheduler.propose(CHAT, [reader("a")], { group: 99, taskMs: 9 * taskMs, groupMs: 9 * groupMs }).limits).toEqual({ group, taskMs, groupMs });
});

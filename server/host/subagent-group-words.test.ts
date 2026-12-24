import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import type { ProviderInstance } from "../contracts.ts";
import type { RequestAuth } from "../request-auth.ts";
import { openRuntimeStore, type RuntimeStore } from "../runtime/store.ts";
import type { GroupAuthority, PlannedTask, SubagentEngine } from "../subagent-groups/plan.ts";
import { createGroupScheduler, type TaskRun, type TaskRunResult } from "../subagent-groups/scheduler.ts";
import type { SubagentGroup } from "../subagent-groups/store.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { BINDING } from "../testing/provider-binding.ts";
import { createGroupWords, type GroupWordsDeps } from "./subagent-group-words.ts";

const CHAT = { botId: "chief", threadId: "chat" }, ADA = "p_ada", BO = "p_bo";
const asked = (id: string) => ({ kind: "session", scopes: [], session: { id } }) as unknown as RequestAuth;
const task = (id: string, more: Partial<PlannedTask> = {}): PlannedTask => ({
  id, title: `Task ${id}`, instructions: "Look.", job: "research", access: "read", writes: [], after: [],
  selection: { instanceId: "claude", model: "opus", effort: "high" }, approvalMode: "ask", provider: BINDING, skipped: [], ...more,
});
const writer = (id: string): PlannedTask => task(id, { job: "write", access: "write", writes: ["src/"], approvalMode: "full" });
const settled = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); };

const open: Array<{ store: RuntimeStore; directory: string }> = [];
afterEach(() => { for (const { store, directory } of open.splice(0)) { store.close(); removeTempDir(directory); } });

function world(over: Partial<GroupWordsDeps> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "seira-words-")), store = openRuntimeStore(join(directory, "runtime.db"));
  open.push({ store, directory });
  const live = new Map<string, TaskRun & { end(result: TaskRunResult): Promise<void> }>(), heard: string[] = [], shown: string[] = [];
  const scheduler = createGroupScheduler({ store: store.groups, log: () => {}, runner: {
    run: (run) => new Promise((resolve) => { live.set(run.task.id, { ...run, end: (result) => { resolve(result); return settled(); } }); run.listen!(async (text, may) => { if (!may()) return "not_yours"; heard.push(text); return "taken"; }); }),
    deliver: async () => {}, unreadable: async () => "told", clean: async () => {},
  } });
  const provider = { adapter: { capabilities: { queueing: true }, steer: async () => "steered" } } as unknown as ProviderInstance;
  const state = { provider: provider as ProviderInstance | null, paused: false, held: false, plans: true, person: (id: string): string | null => id, binding: BINDING as typeof BINDING | null,
    authority: { models: [{ instanceId: "claude" }], approvalMode: "full", mayWrite: true } as GroupAuthority | null, meanwhile: () => {} };
  const engine: SubagentEngine = { instanceId: "claude", driverKind: "claudeAgent", enabled: true, snapshot: { state: "available", authenticated: true }, models: { default: "opus", options: [{ id: "opus", label: "Opus" }] }, capabilities: { effortLevels: ["high"] }, guestTurns: "confined", endsSession: true, namesAccount: true };
  const words = createGroupWords({
    scheduler, registry: { get: () => state.provider }, held: () => state.held, paused: () => state.paused, allowed: () => state.authority, mayPropose: () => state.plans,
    approver: (auth) => (auth.kind === "session" ? state.person(auth.session.id) : null),
    current: async () => { const authority = state.authority; await settled(); state.meanwhile(); return authority && { engines: [engine], bound: state.binding && { instance: provider, binding: state.binding }, authority }; },
    waits: (threadId) => store.groups.stoppableIds().some((id) => { const group = store.groups.get(id); return group && group !== "unreadable" && group.phase === "proposed" && group.chat.threadId === threadId; }),
    show: (group) => { shown.push(group.id); return `line-${shown.length}`; }, ...over,
  });
  const read = (id: string) => scheduler.get(id) as SubagentGroup;
  function approved(...tasks: PlannedTask[]): string {
    const { id, digest } = scheduler.propose(CHAT, tasks);
    expect(scheduler.approve(id, digest, ADA)).toMatchObject({ ok: true });
    return id;
  }
  async function done(...tasks: PlannedTask[]): Promise<string> {
    const id = approved(...tasks);
    for (const one of tasks) await live.get(one.id)!.end({ ok: true, text: `${one.id} says` });
    return id;
  }
  const proposals = () => store.groups.ids().map(read).filter(({ phase }) => phase === "proposed");
  return { scheduler, words, state, live, heard, shown, read, approved, done, proposals };
}

it("passes a message of the approver to the task that runs, and nobody else's", async () => {
  const { words, heard, approved, read, state } = world(), id = approved(task("a"), task("b", { after: ["a"] }));
  expect(words.may(read(id), asked(ADA))).toEqual({ message: true });
  expect(words.may(read(id), asked(BO))).toEqual({});
  expect(await words.message(id, "a", "Only page one.", asked(ADA))).toEqual({ ok: true });
  expect(await words.message(id, "a", "Mine.", asked(BO)), "someone who may approve here too, but did not").toEqual({ ok: false, reason: "not_yours" });
  expect(await words.message(id, "a", "x", { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth)).toEqual({ ok: false, reason: "not_yours" });
  expect(await words.message(id, "b", "x", asked(ADA))).toEqual({ ok: false, reason: "not_ready" });
  expect(await words.message(id, "z", "x", asked(ADA))).toEqual({ ok: false, reason: "ended" });
  expect(await words.message("none", "a", "x", asked(ADA))).toEqual({ ok: false, reason: "unknown" });
  state.paused = true;
  expect(await words.message(id, "a", "x", asked(ADA))).toEqual({ ok: false, reason: "held" });
  expect(words.may(read(id), asked(ADA))).toEqual({});
  expect(heard).toEqual(["Only page one."]);
});

it("asks again who the person is when the provider would get the words", async () => {
  const { words, live, heard, approved, state } = world(), id = approved(task("a"));
  live.get("a")!.listen!(async (text, may) => { state.person = () => null; if (!may()) return "not_yours"; heard.push(text); return "taken"; });
  expect(await words.message(id, "a", "x", asked(ADA))).toEqual({ ok: false, reason: "not_yours" });
  expect(heard).toEqual([]);
});

it("says that a provider takes no message while it works, and that a task ended meanwhile", async () => {
  const { words, heard, live, approved, state, read } = world(), id = approved(task("a"), task("b"));
  for (const provider of [null, { adapter: { capabilities: {}, steer: async () => "steered" } }, { adapter: { capabilities: { queueing: true } } }]) {
    state.provider = provider as unknown as ProviderInstance | null;
    expect(words.takes(read(id).tasks[0]!.plan)).toBe(false);
    expect(await words.message(id, "a", "x", asked(ADA))).toEqual({ ok: false, reason: "takes_none" });
  }
  await live.get("a")!.end({ ok: true, text: "Done." });
  expect(await words.message(id, "a", "x", asked(ADA))).toEqual({ ok: false, reason: "ended" });
  expect(heard).toEqual([]);
});

it("makes a plan of a follow-up that waits for its own approval, with the approved model, account, files, level and time", async () => {
  const { scheduler, words, live, shown, read, done } = world(), id = await done(writer("w")), before = read(id);
  live.clear();
  const answer = await words.followUp(id, { taskId: "w", text: "Now the tests." }, asked(ADA));
  expect(answer).toEqual({ ok: true, groupId: shown[0], messageId: "line-1" });
  const next = read(shown[0]!), [{ plan }] = next.tasks as [SubagentGroup["tasks"][number]];
  expect(next).toMatchObject({ phase: "proposed", chat: CHAT, limits: { group: 1, taskMs: before.limits.taskMs, groupMs: before.limits.taskMs } });
  expect(next.approvedBy).toBeUndefined();
  expect(plan).toEqual({ ...writer("w"), instructions: "Now the tests.", follows: { groupId: id, taskId: "w", earlier: [{ instructions: "Look.", messages: [], result: "w says" }] } });
  expect(live.size, "nothing runs").toBe(0);
  expect(scheduler.approve(next.id, before.digest, ADA), "the old approval does not cover it").toEqual({ ok: false, reason: "plan_changed" });
  expect(scheduler.approve(next.id, next.digest, ADA)).toMatchObject({ ok: true });
  expect(live.has("w")).toBe(true);
});

it("may ask for less file access, and for no more than was approved", async () => {
  const { words, done, proposals, scheduler } = world(), reads = await done(task("r")), nothing = await done(task("n", { access: "none" })), writes = await done(writer("w"));
  for (const [id, taskId, access] of [[reads, "r", "write"], [nothing, "n", "read"], [nothing, "n", "write"]] as const)
    expect(await words.followUp(id, { taskId, text: "x", access }, asked(ADA)), `${taskId} ${access}`).toEqual({ ok: false, reason: "more_access" });
  expect(proposals()).toEqual([]);
  for (const access of ["read", "none"] as const) {
    expect(await words.followUp(writes, { taskId: "w", text: "x", access }, asked(ADA))).toMatchObject({ ok: true });
    const [group] = proposals();
    expect(group!.tasks[0]!.plan).toMatchObject({ job: "review", access, writes: [], approvalMode: "ask", selection: writer("w").selection, provider: BINDING });
    scheduler.cancel(group!.id);
  }
});

it("makes no plan for what the person or the provider does not allow any more, also when that changes meanwhile", async () => {
  const { words, state, done, proposals, scheduler } = world(), id = await done(writer("w")), again = () => words.followUp(id, { taskId: "w", text: "x" }, asked(ADA));
  const allows = state.authority!;
  for (const [authority, problem] of [[{ ...allows, models: [] }, "not_approved"], [{ ...allows, approvalMode: "ask" }, "level_not_allowed"], [{ ...allows, mayWrite: false }, "writes_not_allowed"]] as const) {
    state.authority = authority as GroupAuthority;
    expect(await again()).toEqual({ ok: false, reason: "not_possible", problem });
    state.authority = allows;
    state.meanwhile = () => { state.authority = authority as GroupAuthority; };
    expect(await again(), "meanwhile").toEqual({ ok: false, reason: "not_possible", problem });
    Object.assign(state, { authority: allows, meanwhile: () => {} });
  }
  state.binding = { ...BINDING, account: "3f0b8f2e-0000-4000-8000-000000000000" };
  expect(await again()).toEqual({ ok: false, reason: "provider_changed", tasks: [{ taskId: "w", reason: "account_changed" }] });
  state.binding = null;
  expect(await again()).toMatchObject({ ok: false, reason: "provider_changed" });
  state.binding = BINDING;
  state.meanwhile = () => { state.person = () => null; };
  expect(await again()).toEqual({ ok: false, reason: "not_yours" });
  Object.assign(state, { person: (one: string) => one, meanwhile: () => {} });
  expect(await words.followUp(id, { taskId: "w", text: "x" }, asked(BO))).toEqual({ ok: false, reason: "not_yours" });
  state.held = true;
  expect(await again()).toEqual({ ok: false, reason: "held" });
  state.held = false;
  state.meanwhile = () => { scheduler.propose(CHAT, [task("other")]); state.meanwhile = () => {}; };
  expect(await again()).toEqual({ ok: false, reason: "plan_waits" });
  expect(proposals().map(({ tasks }) => tasks[0]!.plan.id)).toEqual(["other"]);
});

it("makes no plan where no helper tasks may be proposed, also when that changes while the providers answer", async () => {
  const { words, state, done, proposals, read } = world(), id = await done(task("a")), again = () => words.followUp(id, { taskId: "a", text: "x" }, asked(ADA));
  state.meanwhile = () => { state.plans = false; };
  expect(await again()).toEqual({ ok: false, reason: "not_here" });
  expect(words.may(read(id), asked(ADA))).toEqual({});
  expect(await again()).toEqual({ ok: false, reason: "not_here" });
  expect(proposals()).toEqual([]);
});

it("follows up only a completed task, and withdraws a plan that nobody can see", async () => {
  const { words, live, approved, proposals, read } = world({ show: () => { throw new Error("no room"); } }), id = approved(task("a"), task("b"));
  expect(await words.followUp(id, { taskId: "a", text: "x" }, asked(ADA))).toEqual({ ok: false, reason: "not_done" });
  await live.get("a")!.end({ ok: false, outcome: "provider_error", text: "It broke." });
  expect(await words.followUp(id, { taskId: "a", text: "x" }, asked(ADA))).toEqual({ ok: false, reason: "not_done" });
  await live.get("b")!.end({ ok: true, text: "Done." });
  expect(words.may(read(id), asked(ADA))).toEqual({ followUp: true });
  await expect(words.followUp(id, { taskId: "b", text: "x" }, asked(ADA))).rejects.toThrow("no room");
  expect(proposals()).toEqual([]);
});

it("keeps the last three tasks of a chain of follow-ups", async () => {
  const { scheduler, words, live, read, done, shown } = world();
  let id = await done(task("a", { instructions: "0" }));
  for (let count = 1; count <= 4; count += 1) {
    expect(await words.followUp(id, { taskId: "a", text: String(count) }, asked(ADA))).toMatchObject({ ok: true });
    id = shown.at(-1)!;
    scheduler.approve(id, read(id).digest, ADA);
    await live.get("a")!.end({ ok: true, text: `r${count}` });
  }
  expect(read(id).tasks[0]!.plan.follows!.earlier).toEqual([1, 2, 3].map((count) => ({ instructions: String(count), messages: [], result: `r${count}` })));
});

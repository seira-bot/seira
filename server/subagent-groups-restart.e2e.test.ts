// A server that crashes while groups of helper tasks wait, run and end: the next start goes on with each where it may,
// repeats nothing that is over, and reports once.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";

import type { PlannedTask } from "./subagent-groups/plan.ts";
import { groupStore, LOCAL_APPROVER, planDigest } from "./subagent-groups/store.ts";
import { CLAUDE, CODEX, CODEX_ANSWER, launchHelperTasks, type HelperTasks, type Lead } from "./testing/helper-tasks-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { BINDING } from "./testing/provider-binding.ts";

const think = (id: string, more: object = {}) => ({ id, title: `Task ${id}`, instructions: `HOLD ${id}. Think.`, job: "research", models: [CLAUDE], ...more });
let fx: HelperTasks;
beforeAll(async () => { fx = await launchHelperTasks(); }, hostTimeout(120_000));
afterAll(async () => { await fx?.close(); }, hostTimeout(60_000));

/** What the server keeps of its groups. Change it only while the server is down. */
function stored(use: (store: ReturnType<typeof groupStore>) => void): void {
  const db = new DatabaseSync(join(fx.dataDir, "runtime.db"));
  try { db.exec("PRAGMA busy_timeout = 5000"); use(groupStore(db, (run) => run())); } finally { db.close(); }
}
/** A group whose first task was changing files when the server died: this fixture has no box to run a real one in. */
function cutWriter(chat: Lead): string {
  const plan = (id: string, more: Partial<PlannedTask>): PlannedTask => ({ id, title: `Task ${id}`, instructions: "Write.", job: "write", access: "write", writes: ["api/"], after: [], selection: { instanceId: CLAUDE.provider, model: CLAUDE.model }, approvalMode: "ask", provider: BINDING, skipped: [], ...more });
  const plans = [plan("cut-write", {}), plan("cut-look", { job: "review", access: "read", writes: [], after: ["cut-write"] })];
  const id = randomUUID(), now = Date.now(), limits = { group: 3, taskMs: 3_600_000, groupMs: 3_600_000 };
  stored((store) => store.insert({ version: 1, id, chat: { botId: chat.id, threadId: chat.threadId }, phase: "running", limits, digest: planDigest(plans, limits), createdAt: now, approvedAt: now, approvedBy: LOCAL_APPROVER, deadlineAt: now + limits.groupMs,
    tasks: [{ plan: plans[0]!, status: "running", starts: 1, startedAt: now, deadlineAt: now + limits.taskMs }, { plan: plans[1]!, status: "queued", starts: 0 }] }));
  return id;
}

it("goes on after a crash: a cut reader runs once more, a cut writer never, and what was over or waited for the person stays so", async () => {
  for (const task of ["cut", "dropped"]) fx.act(task, { hold: true });
  const lead = await fx.lead("Running", [think("cut"), think("over", { models: [CODEX] }), think("dropped"), think("sum", { after: ["cut", "over"] })]);
  const waiting = await fx.lead("Waiting", [think("asked")]), writer = await fx.lead("Writing", []), bystander = await fx.lead("Bystander", []);
  await fx.send(bystander, "STILL-THERE");
  await fx.poll(async () => (await fx.messages(bystander.threadId)).map(({ text }) => text)).toContain("Yes, still here.");
  const group = await fx.proposed(lead), proposal = await fx.proposed(waiting);
  expect((await fx.approve(group)).status).toBe(200);
  await fx.poll(() => ["cut", "over", "dropped"].map((task) => fx.starts(task).length)).toEqual([1, 1, 1]);
  expect((await fx.ask("POST", `/api/subagent-groups/${group.id}/stop`, { taskId: "dropped" })).status).toBe(200);
  await fx.poll(() => fx.statuses(group.id)).toEqual({ cut: "running", over: "completed", dropped: "cancelled", sum: "queued" });
  const said = await fx.messages(bystander.threadId);

  await fx.crash();
  const written = cutWriter(writer);
  await fx.restart();
  await fx.poll(() => fx.starts("cut").length).toBe(2);
  expect(await fx.approve(group), "a phone that lost the first answer approves again").toMatchObject({ status: 200, body: { phase: "running" } });
  fx.release("cut");
  await fx.poll(async () => (await fx.reports(lead, group.id)).length).toBe(1);
  expect(await fx.statuses(group.id)).toEqual({ cut: "completed", over: "completed", dropped: "cancelled", sum: "completed" });
  expect((await fx.view(group.id)).tasks[1]!.text).toBe(CODEX_ANSWER);
  const text = (await fx.reports(lead, group.id))[0]!.text!;
  expect(text).toMatch(/^The helpers have finished: 3 of 4/);
  const at = ["cut", "over", "dropped", "sum"].map((task) => text.indexOf(`**Task ${task}**`));
  expect(at).toEqual(at.toSorted((a, b) => a - b));
  expect(["cut", "over", "dropped", "sum"].map((task) => fx.starts(task).length)).toEqual([2, 1, 1, 1]);

  await fx.poll(async () => (await fx.reports(writer, written)).length).toBe(1);
  expect((await fx.view(written)).tasks).toMatchObject([{ status: "failed", outcome: "interrupted" }, { status: "skipped", skippedFor: "cut-write" }]);
  expect([...fx.starts("cut-write"), ...fx.starts("cut-look")]).toEqual([]);

  expect(await fx.view(proposal.id)).toEqual(proposal);
  expect(fx.starts("asked")).toEqual([]);
  expect((await fx.approve(proposal)).status).toBe(200);
  await fx.poll(async () => (await fx.reports(waiting, proposal.id)).length).toBe(1);
  expect(fx.starts("asked")).toHaveLength(1);
  expect(await fx.messages(bystander.threadId)).toEqual(said);
}, hostTimeout(180_000));

it("does not report again when the crash came between the report and the note that it was given", async () => {
  const lead = await fx.lead("Reported", [think("told")]), group = await fx.proposed(lead);
  expect((await fx.approve(group)).status).toBe(200);
  await fx.poll(async () => (await fx.reports(lead, group.id)).length).toBe(1);
  await fx.crash();
  stored((store) => expect(store.change(group.id, (one) => { one.phase = "done"; return true; })).toBeDefined());
  await fx.restart();
  await fx.poll(() => { let phase = ""; stored((store) => { const one = store.get(group.id); phase = one && one !== "unreadable" ? one.phase : String(one); }); return phase; }).toBe("delivered");
  expect(await fx.reports(lead, group.id)).toHaveLength(1);
  const { notifications } = await fx.done("GET", "/api/notifications") as { notifications: Array<{ threadId: string; body: string }> };
  expect(notifications.filter(({ threadId, body }) => threadId === lead.threadId && body.includes("tasks are done"))).toHaveLength(1);
  expect(fx.starts("told")).toHaveLength(1);
}, hostTimeout(120_000));

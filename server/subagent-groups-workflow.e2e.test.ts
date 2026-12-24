// The whole way of a group of helper tasks on a server with two providers: from the plan on its card to one report in the
// plan's order, with what can go wrong on the way, and nothing changed in any other conversation.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { CLAUDE, CODEX, CODEX_ANSWER, launchHelperTasks, type HelperTasks, type Lead } from "./testing/helper-tasks-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const LINUX = process.platform === "linux";
const think = (id: string, more: object = {}) => ({ id, title: `Task ${id}`, instructions: `HOLD ${id}. Think.`, job: "research", models: [CLAUDE], ...more });
let fx: HelperTasks, bystander: Lead;

beforeAll(async () => {
  // No other system has a box that a task may change files in.
  fx = await launchHelperTasks({ box: LINUX });
  bystander = await fx.lead("Bystander", []);
  await fx.send(bystander, "STILL-THERE");
  await vi.waitFor(async () => expect((await fx.messages(bystander.threadId)).map(({ text }) => text)).toContain("Yes, still here."), { timeout: hostTimeout(45_000), interval: 100 });
  await fx.done("POST", "/api/groups", { name: "Room", memberIds: [bystander.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bystander.id } } });
}, hostTimeout(120_000));
afterAll(async () => { await fx?.close(); }, hostTimeout(60_000));

/** Where the person's own files of this chat are. */
const folderOf = async (lead: Lead): Promise<string | undefined> =>
  (await fx.done("GET", "/api/bots")).bots.find(({ id }: Lead) => id === lead.id).tasks.find(({ threadId }: Lead) => threadId === lead.threadId).cwd;
const finished = (id: string) => fx.poll(async () => (await fx.view(id)).phase).toBe("done");
const oneReport = async (lead: Lead, id: string) => {
  await fx.poll(async () => (await fx.reports(lead, id)).length).toBe(1);
  return (await fx.reports(lead, id))[0]!;
};
const inOrder = (text: string, parts: string[]) => {
  const at = parts.map((part) => text.indexOf(part));
  expect(at, text).not.toContain(-1);
  expect(at, text).toEqual(at.toSorted((a, b) => a - b));
};

it("runs a mixed group once, however often it is approved, and reports in the plan's order, not in the order the tasks ended", async () => {
  fx.act("slow", { hold: true });
  const lead = await fx.lead("Mixed", [think("slow"), think("quick", { models: [CODEX] }), think("sum", { after: ["slow", "quick"] })]);
  // A second conversation of the same bot, next to the one that the group is in.
  await fx.done("POST", `/api/bots/${lead.id}/tasks`, { title: "Another matter" });
  const before = await fx.others(lead);
  expect(before.ownThreads).toHaveLength(1);

  const group = await fx.proposed(lead);
  expect(group).toMatchObject({ phase: "proposed", tasks: [{ id: "slow", selection: { instanceId: "claude", model: CLAUDE.model } }, { id: "quick", selection: { instanceId: "codex", model: CODEX.model } }, { id: "sum", after: ["slow", "quick"] }] });
  expect(["slow", "quick", "sum"].flatMap(fx.starts), "nothing starts before the approval").toEqual([]);
  expect((await Promise.all([1, 2, 3].map(() => fx.approve(group)))).map(({ status }) => status)).toEqual([200, 200, 200]);

  await fx.poll(() => fx.statuses(group.id)).toEqual({ slow: "running", quick: "completed", sum: "queued" });
  await fx.send(lead, "STILL-THERE");
  await fx.poll(async () => (await fx.messages(lead.threadId)).map(({ text }) => text)).toContain("Yes, still here.");
  expect(await fx.approve(group), "approved again while it runs").toMatchObject({ status: 200 });
  expect(await fx.reports(lead, group.id)).toEqual([]);
  fx.release("slow");
  await finished(group.id);

  const [slow, quick, sum] = (await fx.view(group.id)).tasks;
  expect(quick!.text).toBe(CODEX_ANSWER);
  // The fake Claude answers with what it was sent.
  inOrder(sum!.text!, ["HOLD sum.", '"task": "slow"', '"task": "quick"', CODEX_ANSWER]);
  expect(slow!.text).not.toContain(CODEX_ANSWER);
  const { id: reportId, text } = await oneReport(lead, group.id);
  expect(text).toMatch(/^The helpers have finished: 3 of 3/);
  inOrder(text!, ["**Task slow**", "**Task quick**", "**Task sum**"]);

  expect(await fx.approve(group), "approved again when it is over").toMatchObject({ status: 200, body: { phase: "done" } });
  await fx.poll(async () => (await fx.cards(lead)).map(({ subagentGroup }) => subagentGroup)).toEqual([expect.objectContaining({ id: group.id, phase: "done", reportId })]);
  expect(["slow", "quick", "sum"].map((task) => fx.starts(task).map(({ provider }) => provider))).toEqual([["claude"], ["codex"], ["claude"]]);
  expect(await fx.reports(lead, group.id)).toHaveLength(1);
  expect(await fx.others(lead)).toEqual(before);
}, hostTimeout(150_000));

it("keeps the result of the task that worked when another fails, and says why the one that waited for both did not start", async () => {
  fx.act("form", { fail: "API Error: 400 The form is too long" });
  const lead = await fx.lead("Partly", [think("form"), think("api", { models: [CODEX] }), think("check", { after: ["api", "form"] }), think("notes", { after: ["api"] })]);
  const before = await fx.others(lead), group = await fx.proposed(lead);
  expect((await fx.approve(group)).status).toBe(200);
  await finished(group.id);
  expect((await fx.view(group.id)).tasks).toMatchObject([
    { status: "failed", outcome: "provider_error", text: expect.stringContaining("The form is too long") }, { status: "completed", text: CODEX_ANSWER }, { status: "skipped", skippedFor: "form" }, { status: "completed" },
  ]);
  const { text } = await oneReport(lead, group.id);
  expect(text).toMatch(/^The helpers have finished: 2 of 4/);
  inOrder(text!, ["**Task form**", "The form is too long", "**Task api**", CODEX_ANSWER, "**Task check**: did not start, because", "**Task notes**"]);
  expect(fx.starts("form").every(({ provider }) => provider === "claude"), "no other provider stands in").toBe(true);
  expect(fx.starts("check")).toEqual([]);
  expect(await fx.others(lead)).toEqual(before);
}, hostTimeout(120_000));

it("stops one task and then the rest: nothing more starts, and an answer that comes late opens nothing again", async () => {
  for (const task of ["one", "two"]) fx.act(task, { hold: true });
  const lead = await fx.lead("Stopped", [think("one"), think("after-one", { after: ["one"] }), think("two", { models: [CODEX] }), think("after-two", { after: ["two"] })]);
  const before = await fx.others(lead), group = await fx.proposed(lead), stop = (body: object) => fx.ask("POST", `/api/subagent-groups/${group.id}/stop`, body);
  expect((await fx.approve(group)).status).toBe(200);
  await fx.poll(() => [fx.starts("one").length, fx.starts("two").length]).toEqual([1, 1]);

  expect((await stop({ taskId: "one" })).status).toBe(200);
  expect(await fx.statuses(group.id)).toEqual({ one: "cancelled", "after-one": "skipped", two: "running", "after-two": "queued" });
  expect(await fx.reports(lead, group.id)).toEqual([]);
  expect((await stop({})).status).toBe(200);
  const over = { one: "cancelled", "after-one": "skipped", two: "cancelled", "after-two": "cancelled" };
  expect(await fx.statuses(group.id)).toEqual(over);
  for (const task of ["one", "two"]) fx.release(task);
  await finished(group.id);
  expect((await oneReport(lead, group.id)).text).toMatch(/^The helpers have finished: 0 of 4/);

  expect(await stop({})).toMatchObject({ status: 409, body: { reason: "over" } });
  expect(await fx.approve(group)).toMatchObject({ status: 200, body: { phase: "done" } });
  // Another group runs from start to end, so whatever the stopped one still had to do would show.
  const next = await fx.lead("Next", [think("later")]), other = await fx.proposed(next);
  expect((await fx.approve(other)).status).toBe(200);
  await finished(other.id);
  expect(await fx.statuses(group.id)).toEqual(over);
  expect(await fx.reports(lead, group.id)).toHaveLength(1);
  expect(["one", "after-one", "two", "after-two"].map((task) => fx.starts(task).length)).toEqual([1, 0, 1, 0]);
  const { bots, said } = await fx.others(lead);
  expect(bots.filter(({ id }) => id !== next.id)).toEqual(before.bots);
  expect(said).toMatchObject(before.said);
}, hostTimeout(150_000));

const REFUSED: Array<[string, object, string]> = [
  ["a provider that can't be held to reading, though another one could", think("denied", { job: "review", models: [CODEX] }), "codex / gpt-fake-default: its provider cannot hold a helper to that file access"],
  ["a model that the person did not allow, though the next choice is allowed", think("denied", { models: [{ provider: "claude", model: "claude-opus-5-5" }, CLAUDE] }), "claude / claude-opus-5-5: the person has not allowed it"],
  ["a provider that is not there", think("denied", { models: [{ provider: "elsewhere", model: "any" }] }), "elsewhere / any: no AI provider here has that name"],
  ...["../outside", "/etc/", ".git/hooks/", ".claude/"].map((path): [string, object, string] => [`changes to ${path}`, think("denied", { job: "write", writes: [path] }), `"${path}"`]),
];
it("shows and starts nothing when a task names a place or a provider that it may not have, and tells the bot why", async () => {
  for (const [what, task, why] of REFUSED) {
    const lead = await fx.lead("Denied", [think("fine"), task], true);
    await fx.send(lead, "HELP-ME");
    await fx.poll(() => fx.refusals(lead)).toEqual([expect.stringContaining(why)]);
    expect(await fx.cards(lead), what).toEqual([]);
  }
  expect([...fx.starts("fine"), ...fx.starts("denied")]).toEqual([]);
}, hostTimeout(180_000));

it("starts nothing when a provider has another account than on the card, and says which task", async () => {
  const lead = await fx.lead("Account", [think("mine"), think("theirs", { models: [CODEX] })]), group = await fx.proposed(lead);
  fx.signInCodex("bo@example.test", "workspace-two");
  try {
    expect(await fx.approve(group)).toMatchObject({ status: 409, body: { reason: "provider_changed", tasks: [{ taskId: "theirs", reason: "account_changed" }] } });
    expect((await fx.view(group.id)).phase).toBe("proposed");
    expect([...fx.starts("mine"), ...fx.starts("theirs")]).toEqual([]);
  } finally { fx.signInCodex("ada@example.test", "workspace-one"); }
}, hostTimeout(90_000));

it("does not give a task to another provider when its model is taken back after the plan was shown", async () => {
  const lead = await fx.lead("Taken back", [think("kept"), think("gone", { models: [CODEX, CLAUDE] })]), group = await fx.proposed(lead);
  const both = [{ instanceId: "claude", model: CLAUDE.model }, { instanceId: "codex", model: CODEX.model }];
  await fx.done("PUT", "/api/subagent-groups/models", { models: both.slice(0, 1) });
  try {
    expect((await fx.approve(group)).status).toBe(200);
    await finished(group.id);
    expect((await fx.view(group.id)).tasks).toMatchObject([{ status: "completed" }, { status: "failed", outcome: "model_not_allowed" }]);
    expect((await oneReport(lead, group.id)).text).toContain("**Task gone**: did not finish (Not started: the model is no longer approved for this group.)");
    expect(fx.starts("gone")).toEqual([]);
  } finally { await fx.done("PUT", "/api/subagent-groups/models", { models: both }); }
}, hostTimeout(90_000));

it.skipIf(!LINUX)("lets two providers change files at once, shows the reviewer both changes, and leaves the person's folder to the person", async () => {
  fx.act("write-api", { hold: true, writes: { "api/new.txt": "api\n" } });
  fx.act("write-form", { writes: { "form/new.txt": "form\n" } });
  const writer = (id: string, model: object, folder: string) => ({ id, title: `Task ${id}`, instructions: `HOLD ${id}. Write.`, job: "write", writes: [folder], models: [model] });
  const lead = await fx.lead("Writers", [writer("write-api", CLAUDE, "api/"), writer("write-form", CODEX, "form/"), think("look", { job: "review", after: ["write-api", "write-form"] })]);
  await fx.send(lead, "STILL-THERE");
  await fx.poll(() => folderOf(lead)).toEqual(expect.any(String));
  const folder = (await folderOf(lead))!;
  writeFileSync(join(folder, "notes.md"), "mine\n");
  const files = () => (readdirSync(folder, { recursive: true }) as string[]).toSorted(), had = files(), before = await fx.others(lead);
  const group = await fx.proposed(lead);
  expect((await fx.approve(group)).status).toBe(200);
  await fx.poll(() => fx.statuses(group.id)).toEqual({ "write-api": "running", "write-form": "completed", look: "queued" });
  fx.release("write-api");
  await finished(group.id);

  expect((await fx.view(group.id)).tasks).toMatchObject([
    { status: "completed", changes: { state: "kept", list: [{ path: "api/new.txt", change: "added" }] } }, { status: "completed", changes: { state: "kept", list: [{ path: "form/new.txt", change: "added" }] } }, { status: "completed" },
  ]);
  expect(fx.starts("look")).toEqual([{ provider: "claude", files: expect.objectContaining({ "notes.md": "mine\n", "api/new.txt": "api\n", "form/new.txt": "form\n" }) }]);
  for (const task of ["write-api", "write-form"]) expect(Object.keys(fx.starts(task)[0]!.files).filter((name) => name.endsWith("new.txt")), "a writer sees no other writer").toEqual([]);
  expect(files()).toEqual(had);
  const at = `/api/subagent-groups/${group.id}`;
  expect(await fx.done("POST", `${at}/bring`, { taskId: "write-api" })).toMatchObject({ tasks: [{ changes: { state: "brought" } }, { changes: { state: "kept" } }, {}] });
  expect(await fx.done("POST", `${at}/discard`, { taskId: "write-form" })).toMatchObject({ tasks: [{ changes: { state: "brought" } }, { changes: { state: "discarded" } }, {}] });
  expect(readFileSync(join(folder, "api", "new.txt"), "utf8")).toBe("api\n");
  expect(files()).toEqual([...had, "api", join("api", "new.txt")].toSorted());
  expect(await fx.others(lead)).toEqual(before);
}, hostTimeout(150_000));

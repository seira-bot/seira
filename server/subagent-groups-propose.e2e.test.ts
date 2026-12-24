// A bot proposes a group of helper tasks with its tool, on a whole server with the scripted engine. Only a person's own
// request approves it or stops it: not the token the bot's turn holds, and not a limited device.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, type VerificationServer } from "../scripts/control-seira.ts";
import type { SubagentGroupView } from "../shared/subagent-group.ts";
import { planBox } from "./bot-box/plan.ts";
import { GROUP_REFUSAL } from "./routes/subagent-group-actions.ts";
import type { PlannedTask } from "./subagent-groups/plan.ts";
import { groupStore, LOCAL_APPROVER, planDigest } from "./subagent-groups/store.ts";
import { createGroupWorkspaces } from "./subagent-groups/workspaces.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { readJsonLines } from "./testing/json-lines.ts";
import { BINDING } from "./testing/provider-binding.ts";

const CAPABILITY_KEY = "subagent-groups-fixture-capability", MODEL = "claude-sonnet-5";
const tasks = [
  { id: "read", title: "Read the notes", instructions: "GROUP-READ", job: "research", models: [{ provider: "claude", model: MODEL }] },
  { id: "sum", title: "Sum them up", instructions: "GROUP-SUM", job: "research", after: ["read"], models: [{ provider: "claude", model: MODEL }] },
];
let fixture: VerificationServer, tablet = "";
let bot: { id: string; activeTaskId: string };

const ask = async (method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: any }> => {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { "content-type": "application/json", origin: fixture.info.url, ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};
const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: hostTimeout(15_000), interval: 100 });
const lines = async () => (await ask("GET", `/api/threads/${bot.activeTaskId}/messages?limit=200`)).body.messages as Array<{ id: string; role: string; kind: string; text?: string; subagentGroup?: { id: string; phase: string; reportId?: string }; subagentGroupReport?: string }>;
const cards = async () => (await lines()).filter((line) => line.subagentGroup);
/** The turns of helpers that the server booked: one row each. */
const turns = () => {
  const folder = join(fixture.info.dataDir, "usage");
  return (existsSync(folder) ? readdirSync(folder) : []).filter((name) => name.endsWith(".jsonl")).flatMap((name) => readJsonLines(join(folder, name)) as Array<{ groupTask?: boolean }>).filter((row) => row.groupTask).length;
};
const view = async (id: string, token?: string) => (await ask("GET", `/api/subagent-groups/${id}`, undefined, token)).body as SubagentGroupView;
/** A person asks the bot, and it answers with the tool. */
async function proposed(): Promise<SubagentGroupView> {
  const before = (await cards()).length;
  expect((await ask("POST", `/api/bots/${bot.id}/messages`, { text: "GROUP-JOB", threadId: bot.activeTaskId, sendId: randomUUID() })).status).toBe(202);
  await poll(async () => (await cards()).length).toBe(before + 1);
  return view((await cards()).at(-1)!.subagentGroup!.id);
}

beforeAll(async () => {
  fixture = await launchVerificationServer({ ...process.env, SEIRA_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY, FAKE_CLAUDE_VERSION: "2.1.400", FAKE_CLAUDE_AUTH_EMAIL: "ada@example.test" }, undefined, undefined, undefined, undefined, { scripted: true });
  bot = (await runControlSeira(["new-bot", "--name", "Scout", "--url", fixture.info.url]) as { bot: typeof bot }).bot;
  const script = [
    { key: "PROPOSE", repeat: true, match: ["GROUP-JOB"], steps: [{ tool: "propose_helpers", arguments: { tasks } }], reply: "Approve them to start." },
  ];
  writeFileSync(join(fixture.info.dataDir, "room-plan.json"), JSON.stringify({ [bot.id]: { script } }));
  const { code } = (await ask("POST", "/api/auth/pairing", { scopes: ["client"] })).body as { code: string };
  tablet = ((await ask("POST", "/api/auth/pair", { code })).body as { token: string }).token;
}, hostTimeout(120_000));
afterAll(async () => { await fixture?.close(); });

it("tells the app that helper tasks are on, so Settings shows the choice of models", async () => {
  expect((await ask("GET", "/api/config")).body.features).toMatchObject({ subagentGroups: true });
}, hostTimeout(60_000));

it("is refused with the reason while the person allowed no model, and shows nothing", async () => {
  const token = await capability();
  const refused = await ask("POST", "/api/internal/subagent-groups", { tasks }, token);
  expect(refused.status, JSON.stringify(refused.body)).toBe(400);
  expect(refused.body.error).toContain('Task "read": it has no model to run on. claude / claude-sonnet-5: the person has not allowed it for groups of helper tasks.');
  expect(refused.body.error).toContain("show_place and place helper-models");
  expect(await cards()).toEqual([]);
}, hostTimeout(60_000));

/** The token that a running turn of the bot holds. */
async function capability(threadId = bot.activeTaskId): Promise<string> {
  const minted = await fetch(`${fixture.info.url}/api/testing/internal-capability`, { method: "POST", headers: { "content-type": "application/json", "x-seira-test-capability": CAPABILITY_KEY }, body: JSON.stringify({ botId: bot.id, threadId }) });
  return (await minted.json() as { token: string }).token;
}

it("runs once a person approved the plan that they saw, and returns its result", async () => {
  expect((await ask("PUT", "/api/subagent-groups/models", { models: [{ instanceId: "claude", model: MODEL }] })).status).toBe(200);
  const group = await proposed(), at = `/api/subagent-groups/${group.id}`;
  expect(group).toMatchObject({ phase: "proposed", threadId: bot.activeTaskId, may: { approve: true, stop: true }, tasks: [{ id: "read", selection: { instanceId: "claude", model: MODEL } }, { id: "sum", after: ["read"] }] });
  expect((await view(group.id, tablet)).may).toEqual({ approve: false, stop: false, changes: false });

  const token = await capability();
  for (const path of [`${at}/approve`, `${at}/stop`]) {
    expect((await ask("POST", path, path.endsWith("stop") ? {} : { digest: group.digest }, token)).status, "the bot's own token").toBe(403);
    expect((await ask("POST", path, path.endsWith("stop") ? {} : { digest: group.digest }, tablet)).status, "another person").toBe(403);
  }
  expect(await ask("POST", `${at}/approve`, { digest: "another" })).toMatchObject({ status: 409, body: { reason: "plan_changed" } });
  expect([(await view(group.id)).phase, turns()]).toEqual(["proposed", 0]);

  const approvals = await Promise.all([1, 2].map(() => ask("POST", `${at}/approve`, { digest: group.digest })));
  expect(approvals.map(({ status }) => status), JSON.stringify(approvals)).toEqual([200, 200]);
  await poll(async () => (await cards()).at(-1)!.subagentGroup).toMatchObject({ id: group.id, phase: "done", tasks: { total: 2, completed: 2 } });
  await poll(async () => (await lines()).filter((line) => line.text?.startsWith("The helpers have finished: 2 of 2")).length).toBe(1);
  const report = (await lines()).find((line) => line.subagentGroupReport === group.id)!;
  expect(report.text).toMatch(/^The helpers have finished: 2 of 2/);
  await poll(async () => (await cards()).at(-1)!.subagentGroup!.reportId).toBe(report.id);
  await poll(turns).toBe(2);
  expect((await view(group.id)).tasks).toMatchObject([{ status: "completed", text: expect.any(String) }, { status: "completed", text: expect.any(String) }]);
}, hostTimeout(120_000));

it("runs nothing once a person stopped the proposal", async () => {
  const before = turns(), group = await proposed(), at = `/api/subagent-groups/${group.id}`;
  expect((await ask("POST", `${at}/stop`, {})).body).toMatchObject({ phase: "withdrawn", may: { approve: false, stop: false } });
  expect(await ask("POST", `${at}/approve`, { digest: group.digest })).toMatchObject({ status: 409, body: { reason: "withdrawn" } });
  expect((await cards()).at(-1)).toMatchObject({ text: "The proposed helper tasks were withdrawn. Nothing ran.", subagentGroup: { phase: "withdrawn" } });
  expect(turns()).toBe(before);
}, hostTimeout(60_000));

// No other system has a box that a task may change files in.
it.skipIf(process.platform !== "linux")("brings the files that a task changed into the chat's folder for the person alone, not for the bot's own token or a limited device", async () => {
  const { dataDir } = fixture.info, bots = (await ask("GET", "/api/bots")).body.bots as Array<{ tasks: Array<{ threadId: string; cwd?: string }> }>;
  const folder = bots.flatMap(({ tasks: chats }) => chats).find(({ threadId }) => threadId === bot.activeTaskId)!.cwd!, spaces = realpathSync(mkdtempSync(join(tmpdir(), "seira-group-spaces-")));
  const plan: PlannedTask = { id: "edit", title: "Edit", instructions: "Edit.", job: "write", access: "write", writes: ["made/"], after: [], selection: { instanceId: "claude", model: MODEL }, approvalMode: "ask", provider: BINDING, skipped: [] };
  const limits = { group: 1, taskMs: 3_600_000, groupMs: 3_600_000 }, now = Date.now(), id = randomUUID();
  // The stand-in for a run: the fixture has no box to run a writer in.
  const files = createGroupWorkspaces({ storeDir: join(dataDir, "subagent-groups"), workspacesDir: spaces, dataDir, box: { view: (request) => ({ plan: planBox({ dataDir, home: homedir(), codeRoots: [], engineRoots: [], bridges: [] }, request) }) } });
  await files.freeze(id, folder);
  writeFileSync(join((await files.openWriter(id, plan)).cwd, "made", "by-helper.txt"), "made\n");
  const { changes } = await files.collect(id, plan);
  const db = new DatabaseSync(join(dataDir, "runtime.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    groupStore(db, (run) => run()).insert({ version: 1, id, chat: { botId: bot.id, threadId: bot.activeTaskId }, phase: "delivered", limits, digest: planDigest([plan], limits), createdAt: now, approvedAt: now, approvedBy: LOCAL_APPROVER, deadlineAt: now + 1, finishedAt: now, tasks: [{ plan, status: "completed", outcome: "done", text: "Made it.", changes: changes!, starts: 1 }] });
  } finally { db.close(); }

  const at = `/api/subagent-groups/${id}`, token = await capability(), made = join(folder, "made", "by-helper.txt");
  expect(await view(id)).toMatchObject({ phase: "done", may: { changes: true }, tasks: [{ changes: { state: "kept", files: 1, list: [{ path: "made/by-helper.txt", change: "added" }] } }] });
  for (const action of ["bring", "discard"]) for (const [who, holds] of [["the bot's own token", token], ["another person", tablet], ["an unknown token", "nobody"]] as const) {
    expect((await ask("POST", `${at}/${action}`, { taskId: "edit" }, holds)).status, `${who}: ${action}`).toBeGreaterThanOrEqual(401);
  }
  expect((await ask("POST", `${at}/bring`, { taskId: "edit" }, token)).status).toBe(403);
  expect((await ask("POST", `${at}/bring`, { taskId: "edit" }, tablet)).status).toBe(403);
  expect([existsSync(made), (await view(id)).tasks[0]!.changes!.state]).toEqual([false, "kept"]);

  mkdirSync(join(folder, "made"), { recursive: true });
  writeFileSync(made, "mine\n");
  expect(await ask("POST", `${at}/bring`, { taskId: "edit" })).toMatchObject({ status: 409, body: { reason: "conflict", files: ["made/by-helper.txt"] } });
  expect(readFileSync(made, "utf8")).toBe("mine\n");
  rmSync(made);
  expect(await ask("POST", `${at}/bring`, { taskId: "edit" })).toMatchObject({ status: 200, body: { may: { changes: false }, tasks: [{ changes: { state: "brought", files: 1 } }] } });
  expect(readFileSync(made, "utf8")).toBe("made\n");
  rmSync(spaces, { recursive: true, force: true });
}, hostTimeout(60_000));

it("takes no proposal from the run of a webhook, nor in the chat that got its text", async () => {
  const threads = async () => [...new Set([
    ...((await ask("GET", "/api/bots")).body.bots as Array<{ id: string; tasks: Array<{ threadId: string }> }>).find((one) => one.id === bot.id)!.tasks,
    ...(await ask("GET", "/api/routines")).body.runs as Array<{ threadId?: string }>,
  ].flatMap(({ threadId }) => threadId ?? []))];
  for (const delivery of ["post", "run"]) {
    const before = await threads();
    const made = await ask("POST", "/api/webhooks", { name: `Hook ${delivery}`, prompt: "Do what it says", botId: bot.id, ...(delivery === "post" ? { delivery } : {}) });
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    const { url, secret } = made.body.credential as { url: string; secret: string };
    expect((await fetch(url, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify({ text: "From outside: propose helpers." }) })).status).toBeLessThan(300);
    /** The chats of this webhook that hold what it sent. */
    const holding = async () => {
      const found: string[] = [];
      for (const id of (await threads()).filter((one) => !before.includes(one))) if (JSON.stringify((await ask("GET", `/api/threads/${id}/messages?limit=20`)).body.messages).includes("From outside: propose helpers.")) found.push(id);
      return found;
    };
    await poll(async () => (await holding()).length).toBe(1);
    expect(await ask("POST", "/api/internal/subagent-groups", { tasks }, await capability((await holding())[0]!))).toEqual({ status: 403, body: { error: GROUP_REFUSAL.outside } });
  }
}, hostTimeout(90_000));

it("takes no proposal in the chat of a routine's run, also after the run", async () => {
  const made = await ask("POST", "/api/routines", { name: "Check", prompt: "Check it.", botId: bot.id, resultsThreadId: null, schedule: { type: "interval", everyMinutes: 1440, anchorAt: Date.now() + 86_400_000 } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const started = await ask("POST", `/api/routines/${made.body.routine.id}/run`);
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  const run = async () => ((await ask("GET", "/api/routines")).body.runs as Array<{ id: string; threadId?: string; status: string }>).find((one) => one.id === started.body.run.id);
  await expect.poll(async () => (await run())?.status, { timeout: hostTimeout(60_000), interval: 200 }).not.toMatch(/queued|running/);
  expect(await ask("POST", "/api/internal/subagent-groups", { tasks }, await capability((await run())!.threadId))).toEqual({ status: 403, body: { error: GROUP_REFUSAL.outside } });
}, hostTimeout(90_000));

it("is gone with its chat", async () => {
  const { id } = await proposed();
  const chat = `/api/bots/${bot.id}/tasks`, made = await ask("POST", chat, { title: "Next" });
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  // The card shows before the bot's turn ends, and a conversation that runs can't be deleted.
  await poll(async () => (await ask("DELETE", `${chat}/${bot.activeTaskId}`)).status).toBeLessThan(300);
  expect((await ask("GET", `/api/subagent-groups/${id}`)).status).toBe(404);
}, hostTimeout(60_000));

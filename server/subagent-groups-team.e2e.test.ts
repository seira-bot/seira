// Whose subagent groups a Stop ends in a Team Cloud chat that several people read, and what ends the groups of someone
// who left. Disposable homes and the synthetic Claude CLI; nothing leaves this machine.
import { randomBytes, randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";

import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { personKey } from "./person-key.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { runningGroups } from "./testing/running-group.ts";

const ENGINE = `process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/tool-calls.json";
process.env.FAKE_CLAUDE_RELEASE = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/release";`;
const keyOf = (name: string) => personKey({ id: "", email: `${name}@acme.test` });
const [ADA, PRIYA, TOM] = [keyOf("ada"), keyOf("priya"), keyOf("tom")];

let fx: CloudSendFixture, team: CloudTeamFixture;
let ada = "", priya = "", tom = "", botId = "", shared = "";
// The end of a group makes the server look at the others, so one that nobody stopped can read "refused" after that.
const { running, outcome, stops, firstLook } = runningGroups(() => join(team.home, ".seira"));

const home = (name: string) => join(team.home, name);
const group = (approver: string, threadId = shared, bot = botId) => running({ botId: bot, threadId }, approver);
/** Makes the server end the running groups that may not go on, and starts none. */
const look = (id: string): string => { void team.as(tom, "PUT", "/api/subagent-groups/models", { models: [{ instanceId: "claude" }] }).catch(() => {}); return id; };
const stop = (token: string) => team.as(token, "POST", `/api/bots/${botId}/interrupt`, { threadId: shared });
const send = (token: string, text: string) => team.as(token, "POST", `/api/bots/${botId}/messages`, { text, threadId: shared, sendId: randomUUID() });
const rows = async () => (await team.as(ada, "GET", `/api/threads/${shared}/messages?limit=200`)).body.messages as Array<{ kind: string; role: string; tool?: unknown; requestCancelled?: boolean }>;
const busy = async () => {
  const bot = ((await team.as(ada, "GET", "/api/bots?messages=0")).body.bots as Array<{ id: string; tasks?: Array<{ threadId: string; busy?: boolean }> }>).find((one) => one.id === botId);
  return Boolean(bot?.tasks?.find((task) => task.threadId === shared)?.busy);
};
const idle = () => expect.poll(busy, { timeout: hostTimeout(60_000), interval: 100 }).toBe(false);
/** Priya's request holds in a tool call until `release`. */
async function priyaRuns() {
  rmSync(home("release"), { force: true });
  writeFileSync(home("tool-calls.json"), JSON.stringify([{ name: "Bash", input: { command: "gh run watch 42" }, hold: true }]));
  const holds = async () => (await rows()).filter((row) => row.kind === "activity" && JSON.stringify(row.tool ?? {}).includes("gh run watch 42")).length;
  const before = await holds();
  expect((await send(priya, "Watch CI for PR 42")).status).toBe(202);
  await expect.poll(holds, { timeout: hostTimeout(30_000), interval: 100 }).toBe(before + 1);
}
function release() {
  writeFileSync(home("release"), "");
  writeFileSync(home("tool-calls.json"), "[]");
}

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-groups-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-groups", name: "Acme", engine: ENGINE, roster: true, env: { SEIRA_BOT_BOX: "0" } } });
  team = fx.team!;
  release();
  ada = (await team.pair({ email: "ada@acme.test", role: "owner" })).token!;
  priya = (await team.pair({ email: "priya@acme.test", role: "member" })).token!;
  tom = (await team.pair({ email: "tom@acme.test", role: "member" })).token!;
  for (const [token, name] of [[ada, "Ada"], [priya, "Priya"], [tom, "Tom"]]) expect((await team.as(token, "PUT", "/api/me", { name })).status).toBe(200);
  const created = await team.as(ada, "POST", "/api/bots", { name: "Scout", visibility: "everyone" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  botId = created.body.bot.id;
  shared = created.body.bot.threadId;
  await firstLook({ botId, threadId: shared }, ADA);
  // When that look was over before, its group still runs.
  await stop(ada);
}, hostTimeout(120_000));

/** Ends what a test left, so that the next one starts with no group and no turn. */
afterEach(async () => {
  release();
  await stop(ada);
  await idle();
}, hostTimeout(90_000));

afterAll(async () => { await fx?.close(); });

it("after Priya's turn is over, Tom ends his own group and nobody else's, and she cannot end his", async () => {
  await priyaRuns();
  release();
  await idle();
  const asked = async () => (await rows()).findLast((row) => row.role === "user");
  const request = await asked();
  const his = group(TOM);
  const refused = await stop(priya);
  expect([refused.status, refused.body.error]).toEqual([403, "Only Tom or an admin can stop this."]);
  expect((await send(priya, "stop")).status).toBe(403);
  expect(outcome(his)).toBe("running");
  const hers = group(PRIYA);
  expect((await stop(tom)).status).toBe(200);
  expect(outcome(his)).toBe("stopped");
  expect(outcome(hers)).not.toBe("stopped");
  expect(await asked(), "her finished request is not stopped with his group").toEqual(request);
}, hostTimeout(120_000));

it.each([["the Stop button", stop, 200], ["a typed stop", (token: string) => send(token, "stop"), 202]] as const)("next to Priya's turn, %s of Tom ends his own group and leaves her turn and her group", async (_way, press, status) => {
  await priyaRuns();
  const his = group(TOM), hers = group(PRIYA);
  const pressed = await press(tom);
  expect(pressed.status, JSON.stringify(pressed.body)).toBe(status);
  expect(outcome(his)).toBe("stopped");
  const again = await press(tom);
  expect([again.status, again.body.error]).toEqual([403, "Only Priya or an admin can stop this."]);
  expect(outcome(hers)).not.toBe("stopped");
  expect(await busy()).toBe(true);
}, hostTimeout(120_000));

it("Priya's Stop ends her turn and her group, not Tom's", async () => {
  await priyaRuns();
  const his = group(TOM), hers = group(PRIYA);
  expect((await stop(priya)).status).toBe(200);
  expect(outcome(hers)).toBe("stopped");
  expect(outcome(his)).not.toBe("stopped");
  await idle();
}, hostTimeout(120_000));

it("an Owner's Stop ends the groups of everyone in the chat", async () => {
  const all = [group(TOM), group(PRIYA)];
  expect((await stop(ada)).status).toBe(200);
  expect(all.map(outcome)).toEqual(["stopped", "stopped"]);
}, hostTimeout(60_000));

it("a routine run that is cancelled ends the groups in its own chat that the person who cancels approved, and only while it runs", async () => {
  const routine = await team.as(ada, "POST", "/api/routines", { name: "Pay check", prompt: "Check the pay runs.", botId, resultsThreadId: null, schedule: { type: "interval", everyMinutes: 1440, anchorAt: Date.now() + 86_400_000 } });
  expect(routine.status, JSON.stringify(routine.body)).toBe(201);
  rmSync(home("release"), { force: true });
  writeFileSync(home("tool-calls.json"), JSON.stringify([{ name: "Bash", input: { command: "sleep" }, hold: true }]));
  const ran = await team.as(ada, "POST", `/api/routines/${routine.body.routine.id}/run`);
  expect(ran.status, JSON.stringify(ran.body)).toBe(201);
  const run = async () => ((await team.as(ada, "GET", "/api/routines")).body.runs as Array<{ id: string; threadId?: string; status: string }>).find((one) => one.id === ran.body.run.id);
  await expect.poll(async () => (await run())?.threadId, { timeout: hostTimeout(30_000), interval: 100 }).toBeTruthy();
  const { threadId } = (await run())!, act = (what: "seen" | "cancel") => team.as(priya, "POST", `/api/routine-runs/${ran.body.run.id}/${what}`);
  const hers = group(PRIYA, threadId), adas = group(ADA, threadId), elsewhere = group(PRIYA);
  expect((await act("seen")).status).toBe(200);
  expect(outcome(hers)).toBe("running");
  const cancelled = await act("cancel");
  expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
  expect(outcome(hers)).toBe("stopped");
  for (const other of [adas, elsewhere]) expect(outcome(other)).not.toBe("stopped");
  const later = group(PRIYA, threadId);
  expect((await act("cancel")).status).toBe(404);
  expect(outcome(later)).not.toBe("stopped");
  // Ends it, so that its result cannot come in the middle of the next test.
  expect((await team.as(ada, "POST", `/api/bots/${botId}/interrupt`, { threadId })).status).toBe(200);
}, hostTimeout(90_000));

it("tells only the person who approved about the result", async () => {
  const told = async (token: string) => ((await team.as(token, "GET", "/api/notifications")).body.notifications as Array<{ kind: string; body: string }>).filter(({ kind, body }) => kind === "done" && body.includes("0 of 1 tasks are done")).length;
  const before = { ada: await told(ada), priya: await told(priya), tom: await told(tom) };
  const { bot } = (await team.as(ada, "POST", "/api/bots", { name: "Decoy", visibility: "everyone" })).body, his = group(TOM);
  // `look` only ends what may not go on. The end of another group makes the server start this one, whose model is not offered.
  group(ADA, bot.threadId, bot.id);
  expect((await team.as(ada, "POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
  await expect.poll(() => outcome(his), { timeout: hostTimeout(20_000), interval: 100 }).toBe("refused");
  await expect.poll(() => told(tom), { timeout: hostTimeout(20_000), interval: 100 }).toBe(before.tom + 1);
  expect({ ada: await told(ada), priya: await told(priya) }).toEqual({ ada: before.ada, priya: before.priya });
}, hostTimeout(60_000));

it("a model that Priya takes back ends her group, and only her own action does", async () => {
  const hers = group(PRIYA), adas = group(ADA);
  const save = (models: unknown[]) => team.as(priya, "PUT", "/api/subagent-groups/models", { models });
  const saved = await save([{ instanceId: "claude" }]);
  expect([saved.status, saved.body]).toEqual([200, { models: [{ instanceId: "claude" }] }]);
  expect((await team.as(tom, "PUT", "/api/subagent-groups/models", { models: [] })).body).toEqual({ models: [] });
  expect(outcome(hers)).not.toBe("stopped");
  expect((await save([])).status).toBe(200);
  expect((await team.as(priya, "GET", "/api/subagent-groups/models")).body).toEqual({ models: [] });
  // The server may have looked at it, and refused its model, before.
  expect(["stopped", "refused"]).toContain(outcome(hers));
  expect(outcome(adas)).not.toBe("stopped");
}, hostTimeout(60_000));

it("a task that changes files ends in a chat of a Team Cloud, and one that reads does not", async () => {
  const reads = running({ botId, threadId: shared }, ADA);
  await stops(() => look(running({ botId, threadId: shared }, ADA, { job: "write", access: "write", writes: ["a/"] })), hostTimeout(20_000));
  expect(outcome(reads)).not.toBe("stopped");
}, hostTimeout(60_000));

it("the cancel of a routine run that is over ends no group", async () => {
  const routine = await team.as(ada, "POST", "/api/routines", { name: "Short check", prompt: "Check.", botId, resultsThreadId: null, schedule: { type: "interval", everyMinutes: 1440, anchorAt: Date.now() + 86_400_000 } });
  const ran = await team.as(ada, "POST", `/api/routines/${routine.body.routine.id}/run`);
  expect(ran.status, JSON.stringify(ran.body)).toBe(201);
  const run = async () => ((await team.as(ada, "GET", "/api/routines")).body.runs as Array<{ id: string; threadId?: string; status: string }>).find((one) => one.id === ran.body.run.id);
  await expect.poll(async () => (await run())?.status, { timeout: hostTimeout(60_000), interval: 100 }).toBe("completed");
  const adas = group(ADA, (await run())!.threadId!);
  await team.as(ada, "POST", `/api/routine-runs/${ran.body.run.id}/cancel`);
  expect(outcome(adas)).not.toBe("stopped");
}, hostTimeout(90_000));

it("the groups of someone whose access to the bot is lowered to viewing end", async () => {
  const his = group(TOM), adas = group(ADA);
  const share = async (access: object) => { const saved = await team.as(ada, "PUT", `/api/bots/${botId}/access`, access); expect(saved.status, JSON.stringify(saved.body)).toBe(200); };
  await share({ everyone: "view", people: { "priya@acme.test": "chat" } });
  await expect.poll(() => outcome(his), { timeout: hostTimeout(20_000), interval: 100 }).not.toBe("running");
  await stops(() => look(group(TOM)), hostTimeout(20_000));
  expect(outcome(adas)).not.toBe("stopped");
  await share({ everyone: "chat", people: {} });
}, hostTimeout(60_000));

it("a group is there only for who sees its chat, and only its approver or an Owner stops it by itself", async () => {
  const own = await team.as(ada, "POST", "/api/bots", { name: "Diary", visibility: "admins" });
  expect(own.status, JSON.stringify(own.body)).toBe(201);
  const hidden = group(ADA, own.body.bot.threadId, own.body.bot.id), his = group(TOM);
  const act = (token: string, id: string, path = "") => team.as(token, path ? "POST" : "GET", `/api/subagent-groups/${id}${path}`, path ? {} : undefined);
  expect([(await act(ada, hidden)).status, (await act(tom, hidden)).status, (await act(tom, hidden, "/stop")).status]).toEqual([200, 404, 404]);
  expect([(await act(priya, his)).status, (await act(priya, his, "/stop")).status]).toEqual([200, 403]);
  expect(outcome(his)).toBe("running");
  expect((await act(tom, his, "/stop")).status).toBe(200);
  expect(outcome(his)).toBe("stopped");
}, hostTimeout(60_000));

it("the roster check asks about an approver who has no session, and ends the groups of one who is not listed", async () => {
  const uma = (await team.pair({ email: "uma@acme.test", role: "member" })).token!;
  expect((await team.as(uma, "POST", "/api/auth/logout")).status).toBeLessThan(300);
  team.unlist("uma@acme.test");
  // The check asks about her only while her group runs, and a new session makes the server check soon.
  const pairs: Array<ReturnType<typeof team.pair>> = [];
  await stops(() => { const hers = group(keyOf("uma")); pairs.push(team.pair({ email: `max${pairs.length}@acme.test`, role: "member" })); return look(hers); }, hostTimeout(40_000));
  for (const { token } of await Promise.all(pairs)) expect(token).toBeTruthy();
}, hostTimeout(90_000));

it("the roster check ends the groups of someone whom the Admin no longer lists", async () => {
  const ends = stops(() => look(group(PRIYA)), hostTimeout(40_000)), adas = group(ADA);
  team.unlist("priya@acme.test");
  // A new session makes the server check soon.
  expect((await team.pair({ email: "sam@acme.test", role: "member" })).token).toBeTruthy();
  await ends;
  expect(outcome(adas)).not.toBe("stopped");
}, hostTimeout(90_000));

it("the groups of someone who left end at once when the Admin says so", async () => {
  const his = group(TOM), adas = group(ADA);
  expect((await team.signed("POST", "/api/cloud/team/member-left", { email: "tom@acme.test" })).status).toBe(200);
  expect(outcome(his)).toBe("stopped");
  expect(outcome(adas)).not.toBe("stopped");
}, hostTimeout(60_000));

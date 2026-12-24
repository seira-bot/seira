// What ends a running group on a real server, and the notification of its result.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, type VerificationServer } from "../scripts/control-seira.ts";
import { personKey } from "./person-key.ts";
import { GROUP_REFUSAL } from "./routes/subagent-group-actions.ts";
import { LOCAL_APPROVER } from "./subagent-groups/store.ts";
import { runningGroups } from "./testing/running-group.ts";

let fixture: VerificationServer;
let first: { id: string; activeTaskId: string };
const { running, finished, outcome, firstLook, allowed } = runningGroups(() => fixture.info.dataDir);
beforeAll(async () => {
  fixture = await launchVerificationServer({ ...process.env, SEIRA_SUBAGENT_GROUPS: "0", SEIRA_TEST_INTERNAL_CAPABILITY_KEY: "groups-off-fixture-capability" });
  first = await newBot("First");
  await firstLook({ botId: first.id, threadId: first.activeTaskId }, LOCAL_APPROVER);
}, 120_000);
afterAll(async () => { await fixture?.close(); });

const call = async (method: "POST" | "DELETE" | "PATCH" | "PUT", path: string, body: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", origin: fixture.info.url }, body: JSON.stringify(body) });
  expect(response.status, `${path}: ${await response.text()}`).toBeLessThan(300);
};
const newBot = async (name: string) => (await runControlSeira(["new-bot", "--name", name, "--url", fixture.info.url]) as { bot: { id: string; activeTaskId: string } }).bot;

it("makes no plan of a follow-up while helper tasks are turned off", async () => {
  const bot = await newBot("Cy"), at = `${fixture.info.url}/api/subagent-groups/${finished({ botId: bot.id, threadId: bot.activeTaskId }, LOCAL_APPROVER)}`;
  expect(await (await fetch(at)).json()).toMatchObject({ phase: "done", tasks: [{ status: "completed" }], may: { stop: false } });
  expect((await (await fetch(at)).json() as { may: object }).may).not.toHaveProperty("followUp");
  const response = await fetch(`${at}/follow-up`, { method: "POST", headers: { "content-type": "application/json", origin: fixture.info.url }, body: JSON.stringify({ taskId: "a", text: "Go on." }) });
  expect([response.status, await response.json()]).toEqual([409, expect.objectContaining({ reason: "not_here" })]);
}, 60_000);

const WAYS: Array<[string, (bot: { id: string; activeTaskId: string }) => Promise<unknown>]> = [
  ["the Stop button", (bot) => call("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.activeTaskId })],
  ["a typed stop", (bot) => call("POST", `/api/bots/${bot.id}/messages`, { text: "stop", threadId: bot.activeTaskId, sendId: randomUUID() })],
  ["a pause of the bot", (bot) => call("POST", "/api/paused", { kind: "bot", id: bot.id, paused: true })],
  ["the end of the bot", (bot) => call("DELETE", `/api/bots/${bot.id}`, {})],
];
it.each(WAYS)("%s ends the running group, not that of another bot", async (_way, stop) => {
  const bot = await newBot("Ada"), other = await newBot("Bo");
  const id = running({ botId: bot.id, threadId: bot.activeTaskId }, LOCAL_APPROVER), left = running({ botId: other.id, threadId: other.activeTaskId }, LOCAL_APPROVER);
  expect(outcome(id)).toBe("running");
  await stop(bot);
  await expect.poll(() => outcome(id), { timeout: 10_000 }).toBe("stopped");
  expect(outcome(left)).not.toBe("stopped");
}, 60_000);

it("the result of a group is in its chat and in the list of notifications, once", async () => {
  const get = async (path: string) => (await fetch(fixture.info.url + path)).json() as Promise<any>;
  const listed = async () => ((await get("/api/notifications")).notifications as Array<{ threadId: string; kind: string; title: string; body: string }>).filter((one) => one.threadId === first.activeTaskId);
  await expect.poll(async () => (await listed()).length, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(await listed()).toEqual([expect.objectContaining({ kind: "done", title: "First finished", body: expect.stringContaining("0 of 1 tasks are done") })]);
  const lines = (await get(`/api/threads/${first.activeTaskId}/messages?limit=50`)).messages as Array<{ text?: string }>;
  expect(lines.filter((line) => line.text?.startsWith("The helpers have finished"))).toHaveLength(1);
}, 30_000);

it("a lower level of the chat ends the running task that was approved above it, and no other", async () => {
  const bot = await newBot("Cy");
  await call("PATCH", `/api/bots/${bot.id}`, { approvalMode: "full", applyToAllThreads: true });
  const at = { botId: bot.id, threadId: bot.activeTaskId };
  const above = running(at, LOCAL_APPROVER, { job: "write", access: "write", writes: ["a/"], approvalMode: "full" }), below = running(at, LOCAL_APPROVER);
  await call("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask", applyToAllThreads: true });
  await expect.poll(() => outcome(above), { timeout: 10_000 }).toBe("stopped");
  expect(outcome(below)).not.toBe("stopped");
}, 60_000);

it("someone who is taken off the sign-in list loses the group that runs on their approval, and what they allowed", async () => {
  const bot = await newBot("Dee"), bo = personKey({ id: "", email: "bo@acme.test" });
  await signIn(["ada@acme.test"], ["bo@acme.test", "cy@acme.test"]);
  await choice();
  const at = { botId: bot.id, threadId: bot.activeTaskId };
  const his = running(at, bo), owners = running(at, LOCAL_APPROVER);
  await signIn(["ada@acme.test"], ["cy@acme.test"]);
  await expect.poll(() => outcome(his), { timeout: 10_000 }).toBe("stopped");
  expect(outcome(owners)).not.toBe("stopped");
  expect(allowed(bo)).toEqual([]);
}, 60_000);

const CLAUDE = [{ instanceId: "claude" }];
const signIn = (admins: string[], members: string[] = []) => call("PUT", "/api/config", { signIn: { admins, members } });
const ask = (method: string, path: string, body?: unknown, token?: string) => fetch(fixture.info.url + path, {
  method, headers: { "content-type": "application/json", origin: fixture.info.url, ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
});
/** What this device sees as its own choice, after it saved `models` when given. Without a token, the server's own computer. */
async function choice(token?: string, models?: unknown[]): Promise<unknown> {
  const answer = await ask(models ? "PUT" : "GET", "/api/subagent-groups/models", models && { models }, token);
  expect(answer.status).toBe(200);
  return (await answer.json() as { models: unknown }).models;
}
async function pair(scopes: string[]): Promise<{ token: string; id: string }> {
  const { code } = await (await ask("POST", "/api/auth/pairing", { scopes })).json() as { code: string };
  const { token } = await (await ask("POST", "/api/auth/pair", { code })).json() as { token: string };
  const { sessions } = await (await ask("GET", "/api/auth/sessions")).json() as { sessions: Array<{ id: string; createdAt: number }> };
  return { token, id: sessions.toSorted((a, b) => b.createdAt - a.createdAt)[0]!.id };
}

it("on a server of one person's own, what any of their devices takes back is taken back, while a limited device comes and goes", async () => {
  await signIn(["ada@acme.test"]);
  const bot = await newBot("Fay"), at = { botId: bot.id, threadId: bot.activeTaskId };
  const phone = await pair(["admin", "client"]), tablet = await pair(["client"]);
  expect(await choice(phone.token, CLAUDE)).toEqual(CLAUDE);
  expect([await choice(), await choice(tablet.token)]).toEqual([CLAUDE, []]);
  expect((await ask("DELETE", `/api/auth/sessions/${tablet.id}`)).status).toBe(200);
  const mine = running(at, LOCAL_APPROVER);
  expect(await choice(phone.token, [])).toEqual([]);
  expect(["stopped", "refused"]).toContain(outcome(mine));
  expect(allowed(LOCAL_APPROVER)).toEqual([]);
}, 60_000);

it("with two admins, each device has its own choice, and everyone chooses again when the one admin is replaced or a second one comes", async () => {
  await signIn(["ada@acme.test"]);
  await choice(undefined, CLAUDE);
  await signIn(["bo@acme.test"]);
  expect(await choice(), "another person is the one admin now").toEqual([]);
  await choice(undefined, CLAUDE);
  await signIn(["ada@acme.test", "bo@acme.test"]);
  expect(await choice()).toEqual([]);
  const one = await pair(["admin", "client"]), two = await pair(["admin", "client"]);
  await choice(undefined, CLAUDE);
  await choice(one.token, [{ instanceId: "claude", model: "opus" }]);
  expect(await choice(two.token)).toEqual([]);
  expect(await choice(two.token, [])).toEqual([]);
  expect([await choice(), await choice(one.token)]).toEqual([CLAUDE, [{ instanceId: "claude", model: "opus" }]]);
}, 60_000);

it("signs a device out for good while the database is busy, and forgets what it allowed after that", async () => {
  await signIn(["ada@acme.test", "bo@acme.test"]);
  const phone = await pair(["admin", "client"]), key = personKey({ id: phone.id });
  await choice(phone.token, CLAUDE);
  expect(allowed(key)).toEqual(CLAUDE);
  const other = new DatabaseSync(join(fixture.info.dataDir, "runtime.db"));
  try {
    other.exec("BEGIN IMMEDIATE");
    expect((await ask("DELETE", `/api/auth/sessions/${phone.id}`)).status).toBe(200);
    expect(readFileSync(join(fixture.info.dataDir, "sessions.json"), "utf8")).not.toContain(phone.id);
    other.exec("ROLLBACK");
  } finally { other.close(); }
  await choice();
  expect(allowed(key)).toEqual([]);
}, 60_000);

it("takes no proposal while the server does not have groups turned on", async () => {
  const minted = await fetch(`${fixture.info.url}/api/testing/internal-capability`, { method: "POST", headers: { "content-type": "application/json", "x-seira-test-capability": "groups-off-fixture-capability" }, body: JSON.stringify({ botId: first.id, threadId: first.activeTaskId }) });
  const { token } = await minted.json() as { token: string };
  const answer = await ask("POST", "/api/internal/subagent-groups", { tasks: [] }, token);
  expect([answer.status, await answer.json()]).toEqual([403, { error: GROUP_REFUSAL.off }]);
}, 30_000);

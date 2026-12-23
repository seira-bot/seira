// What ends a running group on a real server.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, type VerificationServer } from "../scripts/control-seira.ts";
import { personKey } from "./person-key.ts";
import { LOCAL_APPROVER } from "./subagent-groups/store.ts";
import { runningGroups } from "./testing/running-group.ts";

let fixture: VerificationServer;
const { running, outcome, firstLook, allowed } = runningGroups(() => fixture.info.dataDir);
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  const bot = await newBot("First");
  await firstLook({ botId: bot.id, threadId: bot.activeTaskId }, LOCAL_APPROVER);
}, 120_000);
afterAll(async () => { await fixture?.close(); });

const call = async (method: "POST" | "DELETE" | "PATCH" | "PUT", path: string, body: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", origin: fixture.info.url }, body: JSON.stringify(body) });
  expect(response.status, `${path}: ${await response.text()}`).toBeLessThan(300);
};
const newBot = async (name: string) => (await runControlSeira(["new-bot", "--name", name, "--url", fixture.info.url]) as { bot: { id: string; activeTaskId: string } }).bot;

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
  const members = (list: string[]) => call("PUT", "/api/config", { signIn: { admins: ["ada@acme.test"], members: list } });
  await members(["bo@acme.test"]);
  const at = { botId: bot.id, threadId: bot.activeTaskId }, his = running(at, bo), owners = running(at, LOCAL_APPROVER);
  await members([]);
  await expect.poll(() => outcome(his), { timeout: 10_000 }).toBe("stopped");
  expect(outcome(owners)).not.toBe("stopped");
  expect(allowed(bo)).toEqual([]);
}, 60_000);

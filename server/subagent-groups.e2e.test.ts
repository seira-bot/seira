// What ends a running group on a real server, and the notification of its result.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, type VerificationServer } from "../scripts/control-seira.ts";
import { LOCAL_APPROVER } from "./subagent-groups/store.ts";
import { runningGroups } from "./testing/running-group.ts";

let fixture: VerificationServer;
let first: { id: string; activeTaskId: string };
const { running, outcome, firstLook } = runningGroups(() => fixture.info.dataDir);
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  first = await newBot("First");
  await firstLook({ botId: first.id, threadId: first.activeTaskId }, LOCAL_APPROVER);
}, 120_000);
afterAll(async () => { await fixture?.close(); });

const call = async (method: "POST" | "DELETE", path: string, body: unknown) => {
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

it("the result of a group is in its chat and in the list of notifications, once", async () => {
  const get = async (path: string) => (await fetch(fixture.info.url + path)).json() as Promise<any>;
  const listed = async () => ((await get("/api/notifications")).notifications as Array<{ threadId: string; kind: string; title: string; body: string }>).filter((one) => one.threadId === first.activeTaskId);
  await expect.poll(async () => (await listed()).length, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(await listed()).toEqual([expect.objectContaining({ kind: "done", title: "First finished", body: expect.stringContaining("0 of 1 tasks are done") })]);
  const lines = (await get(`/api/threads/${first.activeTaskId}/messages?limit=50`)).messages as Array<{ text?: string }>;
  expect(lines.filter((line) => line.text?.startsWith("The helpers have finished"))).toHaveLength(1);
}, 30_000);

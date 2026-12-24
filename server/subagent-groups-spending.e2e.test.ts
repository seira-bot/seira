// A task of a group that really runs on a server: what it used, the limit that stops the next one, and that nothing of its
// own thread reaches the app. The scripted engine books $0.01 a turn. A stand-in enterprise layer grants `budgets`.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, type VerificationServer } from "../scripts/control-seira.ts";
import { LOCAL_APPROVER } from "./subagent-groups/store.ts";
import type { PlannedTask } from "./subagent-groups/plan.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { BINDING } from "./testing/provider-binding.ts";
import { runningGroups } from "./testing/running-group.ts";
import { openSse } from "./testing/sse.ts";

let fixture: VerificationServer, layer = "";
const MODEL = { instanceId: "claude", model: "claude-sonnet-5" };
const { running, outcome, firstLook } = runningGroups(() => fixture.info.dataDir);
const newBot = async (name: string) => {
  const { bot } = await runControlSeira(["new-bot", "--name", name, "--url", fixture.info.url]) as { bot: { id: string; activeTaskId: string } };
  return { botId: bot.id, threadId: bot.activeTaskId };
};
beforeAll(async () => {
  layer = mkdtempSync(join(tmpdir(), "seira-fake-layer-groups-"));
  mkdirSync(join(layer, "server"));
  writeFileSync(join(layer, "server", "index.js"), 'export async function register() { return { customer: "Fixture Co", features: ["budgets"], expiresAt: "2099-01-01" }; }\n');
  fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.400", FAKE_CLAUDE_AUTH_EMAIL: "ada@example.test" }, undefined, undefined, undefined, { dir: layer, licenseKey: "fixture-key" });
  await firstLook(await newBot("First"), LOCAL_APPROVER);
}, 120_000);
afterAll(async () => { await fixture?.close(); if (layer) await removeTempDir(layer); });

const call = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", origin: fixture.info.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const answer = await response.json() as any;
  expect(response.status, `${path}: ${JSON.stringify(answer)}`).toBeLessThan(300);
  return answer;
};
/** The end of one group makes the server look at the others. */
async function runs(at: { botId: string; threadId: string }, more: Partial<PlannedTask> = {}): Promise<string> {
  const decoy = await newBot("Decoy");
  // The server answers for a new bot before it reviews the running groups. Its next answer comes after that review, which would stop a group whose model is not allowed.
  await call("GET", "/api/subagent-groups/models");
  const id = running(at, LOCAL_APPROVER, { selection: MODEL, ...more }, null);
  running(decoy, LOCAL_APPROVER, {}, null);
  await call("POST", `/api/bots/${decoy.botId}/interrupt`, { threadId: decoy.threadId });
  await expect.poll(() => outcome(id), { timeout: 20_000 }).not.toBe("running");
  return String(outcome(id));
}
const files = (folder: string) => { try { return readdirSync(join(fixture.info.dataDir, folder)); } catch { return []; } };
const rows = (threadId: string) => files("usage").filter((name) => name.endsWith(".jsonl")).flatMap((name) => readFileSync(join(fixture.info.dataDir, "usage", name), "utf8").trim().split("\n").map((line) => JSON.parse(line)))
  .filter((row) => row.threadId === threadId);
const said = async (threadId: string) => ((await call("GET", `/api/threads/${threadId}/messages?limit=50`)).messages as Array<{ role: string; kind: string; text?: string }>)
  .filter((line) => line.role === "bot" && line.kind === "text" && line.text?.startsWith("The helpers have finished"));

it("counts the task for its chat, shows nothing of its thread, and starts no other once the cap is reached", async () => {
  const at = await newBot("Ada");
  await call("PUT", "/api/subagent-groups/models", { models: [] });
  expect(await runs(at), "no model is allowed yet").toBe("model_not_allowed");
  expect(await call("PUT", "/api/subagent-groups/models", { models: [MODEL] })).toEqual({ models: [MODEL] });
  const first = await newBot("Bound");
  expect(await runs(first, { provider: BINDING }), "the plan names another account than the server's").toBe("refused");
  expect((await said(first.threadId))[0]!.text).toContain("Not started: the address of its AI provider is not the approved one.");
  expect(rows(first.threadId)).toEqual([]);
  const stream = await openSse(`${fixture.info.url}/api/events`);
  try {
    expect(await runs(at), JSON.stringify(await said(at.threadId))).toBe("done");
    await stream.until((frame) => frame.kind === "notify" && frame.notification.threadId === at.threadId);
    await expect.poll(() => rows(at.threadId).length).toBe(1);
    expect(rows(at.threadId)[0]).toMatchObject({ botId: at.botId, botName: "Ada", costUsd: 0.01, costSource: "reported", trigger: { kind: "owner" }, outcome: { status: "ok" }, turnId: expect.any(String), groupTask: true });

    await call("PUT", "/api/usage/caps", { stops: "everything", bots: { [at.botId]: { dailyUsd: 0.01 } } });
    expect(await runs(at)).toBe("refused");
    await expect.poll(async () => (await said(at.threadId)).length).toBe(3);
    expect((await said(at.threadId))[2]!.text).toContain("Not started: Ada’s daily usage cap ($0.01) is reached");
    expect(rows(at.threadId)).toHaveLength(1);

    await call("PUT", "/api/usage/caps", { bots: {} });
    await call("PUT", "/api/config", { budgets: { monthlyUsd: 0.01 } });
    expect(await runs(at)).toBe("refused");
    await expect.poll(async () => (await said(at.threadId)).length).toBe(4);
    expect((await said(at.threadId))[3]!.text).toContain("of $0.01 — an admin can raise it");
    expect(rows(at.threadId)).toHaveLength(1);

    expect(JSON.stringify(stream.frames)).not.toContain("subagent-task-");
    expect(files("events").filter((name) => name.startsWith("subagent-task-"))).toEqual([]);
    expect(((await call("GET", "/api/notifications")).notifications as Array<{ threadId: string; body: string }>).filter((one) => one.threadId === at.threadId).map(({ body }) => body)).toEqual([
      expect.stringContaining("monthly spend limit"), expect.stringContaining("daily usage cap"), expect.stringContaining("No new work starts until"), expect.stringContaining("1 of 1 tasks are done"), expect.stringContaining("no longer approved")]);
  } finally { stream.close(); }
}, 90_000);

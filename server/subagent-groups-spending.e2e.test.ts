// A task of a group that really runs on a server: what it used, the limit that stops the next one, and that nothing of its
// own thread reaches the app. The scripted engine books $0.01 a turn.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, type VerificationServer } from "../scripts/control-seira.ts";
import { LOCAL_APPROVER } from "./subagent-groups/store.ts";
import { runningGroups } from "./testing/running-group.ts";
import { openSse } from "./testing/sse.ts";

let fixture: VerificationServer;
const { running, outcome, firstLook } = runningGroups(() => fixture.info.dataDir);
const newBot = async (name: string) => {
  const { bot } = await runControlSeira(["new-bot", "--name", name, "--url", fixture.info.url]) as { bot: { id: string; activeTaskId: string } };
  return { botId: bot.id, threadId: bot.activeTaskId };
};
beforeAll(async () => {
  fixture = await launchVerificationServer({ ...process.env, SEIRA_TEST_GROUP_MODELS: "1", FAKE_CLAUDE_VERSION: "2.1.400" });
  await firstLook(await newBot("First"), LOCAL_APPROVER);
}, 120_000);
afterAll(async () => { await fixture?.close(); });

const call = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", origin: fixture.info.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const answer = await response.json() as any;
  expect(response.status, `${path}: ${JSON.stringify(answer)}`).toBeLessThan(300);
  return answer;
};
/** The end of one group makes the server look at the others. */
async function runs(at: { botId: string; threadId: string }): Promise<string> {
  const decoy = await newBot("Decoy"), id = running(at, LOCAL_APPROVER, { selection: { instanceId: "claude", model: "claude-sonnet-5" } });
  running(decoy, LOCAL_APPROVER);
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
  const at = await newBot("Ada"), stream = await openSse(`${fixture.info.url}/api/events`);
  try {
    expect(await runs(at), JSON.stringify(await said(at.threadId))).toBe("done");
    await stream.until((frame) => frame.kind === "notify" && frame.notification.threadId === at.threadId);
    await expect.poll(() => rows(at.threadId).length).toBe(1);
    expect(rows(at.threadId)[0]).toMatchObject({ botId: at.botId, botName: "Ada", costUsd: 0.01, costSource: "reported", trigger: { kind: "owner" }, outcome: { status: "ok" }, turnId: expect.any(String) });

    await call("PUT", "/api/usage/caps", { stops: "everything", bots: { [at.botId]: { dailyUsd: 0.01 } } });
    expect(await runs(at)).toBe("refused");
    await expect.poll(async () => (await said(at.threadId)).length).toBe(2);
    expect((await said(at.threadId))[1]!.text).toContain("Not started: Ada’s daily usage cap ($0.01) is reached");
    expect(rows(at.threadId)).toHaveLength(1);

    expect(JSON.stringify(stream.frames)).not.toContain("subagent-task-");
    expect(files("events").filter((name) => name.startsWith("subagent-task-"))).toEqual([]);
    expect(((await call("GET", "/api/notifications")).notifications as Array<{ threadId: string; body: string }>).filter((one) => one.threadId === at.threadId).map(({ body }) => body)).toEqual([
      expect.stringContaining("0 of 1 tasks are done"), expect.stringContaining("No new work starts until"), expect.stringContaining("1 of 1 tasks are done")]);
  } finally { stream.close(); }
}, 90_000);

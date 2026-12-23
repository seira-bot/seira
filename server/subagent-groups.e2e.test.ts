// What ends a running group on a real server. Nothing in the app starts a group yet, so each is written into the
// server's database as one that already runs: it stays there until the server looks at it, and shows how it ended.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, type VerificationServer } from "../scripts/control-seira.ts";
import type { PlannedTask } from "./subagent-groups/plan.ts";
import { groupStore, LOCAL_APPROVER, planDigest, type SubagentGroup } from "./subagent-groups/store.ts";

let fixture: VerificationServer;
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  // The server looks once by itself, when it has read its engines, and refuses what it finds: no model is allowed yet.
  // A group that is there from the start shows when that is over. The next look by itself is an hour later.
  const bot = await newBot("First");
  const seen = running({ botId: bot.id, threadId: bot.activeTaskId });
  for (let wait = 0; wait < 40 && outcome(seen) === "running"; wait += 1) await new Promise((next) => setTimeout(next, 250));
}, 120_000);
afterAll(async () => { await fixture?.close(); });

const call = async (method: "POST" | "DELETE", path: string, body: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", origin: fixture.info.url }, body: JSON.stringify(body) });
  expect(response.status, `${path}: ${await response.text()}`).toBeLessThan(300);
};
const newBot = async (name: string) => (await runControlSeira(["new-bot", "--name", name, "--url", fixture.info.url]) as { bot: { id: string; activeTaskId: string } }).bot;

function groups<T>(use: (store: ReturnType<typeof groupStore>) => T): T {
  const db = new DatabaseSync(join(fixture.info.dataDir, "runtime.db"));
  try { db.exec("PRAGMA busy_timeout = 5000"); return use(groupStore(db, (run) => run())); } finally { db.close(); }
}
function running(chat: SubagentGroup["chat"]): string {
  const plan: PlannedTask = { id: "a", title: "Task a", instructions: "Look.", job: "research", access: "none", writes: [], after: [], selection: { instanceId: "claude", model: "opus" }, approvalMode: "ask", skipped: [] };
  const limits = { group: 1, taskMs: 3_600_000, groupMs: 3_600_000 }, now = Date.now(), id = randomUUID();
  groups((store) => store.insert({ version: 1, id, chat, phase: "running", limits, digest: planDigest([plan], limits), createdAt: now, approvedAt: now, approvedBy: LOCAL_APPROVER, deadlineAt: now + limits.groupMs, tasks: [{ plan, status: "queued", starts: 0 }] }));
  return id;
}
const outcome = (id: string) => { const group = groups((store) => store.get(id)); return group && group !== "unreadable" ? group.tasks[0]!.outcome ?? group.phase : group; };

const WAYS: Array<[string, (bot: { id: string; activeTaskId: string }) => Promise<unknown>]> = [
  ["the Stop button", (bot) => call("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.activeTaskId })],
  ["a typed stop", (bot) => call("POST", `/api/bots/${bot.id}/messages`, { text: "stop", threadId: bot.activeTaskId, sendId: randomUUID() })],
  ["a pause of the bot", (bot) => call("POST", "/api/paused", { kind: "bot", id: bot.id, paused: true })],
  ["the end of the bot", (bot) => call("DELETE", `/api/bots/${bot.id}`, {})],
];
it.each(WAYS)("%s ends the running group, not that of another bot", async (_way, stop) => {
  const bot = await newBot("Ada"), other = await newBot("Bo");
  const id = running({ botId: bot.id, threadId: bot.activeTaskId }), left = running({ botId: other.id, threadId: other.activeTaskId });
  expect(outcome(id)).toBe("running");
  await stop(bot);
  await expect.poll(() => outcome(id), { timeout: 10_000 }).toBe("stopped");
  expect(outcome(left)).not.toBe("stopped");
}, 60_000);

// Whom a task counts for on a personal Cloud: the owner, whose devices share one key that names none of them. Disposable
// homes and the synthetic Claude CLI; nothing leaves this machine.
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import type { PlannedTask } from "./subagent-groups/plan.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { BINDING } from "./testing/provider-binding.ts";
import { runningGroups } from "./testing/running-group.ts";

const MODEL = { instanceId: "claude", model: "claude-sonnet-5" };
let fx: CloudSendFixture;
const dataDir = () => join(fx.root, "cloud", ".seira");
const { running, outcome, firstLook, allowed } = runningGroups(dataDir);
const api = async (method: string, path: string, body?: unknown) => {
  const answer = await fx.onCloud(method, path, body);
  expect(answer.status, `${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
};
const newBot = async (name: string) => { const { bot } = await api("POST", "/api/bots", { name }); return { botId: bot.id as string, threadId: bot.threadId as string }; };
const rows = (threadId: string) => {
  let names: string[] = [];
  try { names = readdirSync(join(dataDir(), "usage")).filter((name) => name.endsWith(".jsonl")); } catch { /* nothing is booked yet */ }
  return names.flatMap((name) => readFileSync(join(dataDir(), "usage", name), "utf8").trim().split("\n").map((line) => JSON.parse(line))).filter((row) => row.threadId === threadId);
};

beforeAll(async () => { fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-groups-${randomBytes(8).toString("hex")}`, cloudEngine: `process.env.FAKE_CLAUDE_VERSION = "2.1.400";` }); }, hostTimeout(120_000));
afterAll(async () => { await fx?.close(); });

it("counts a task that the owner approved for the same person as a message of theirs", async () => {
  const owner = `p_${createHash("sha256").update(`cloud-owner:${fx.cloudMachineId}`).digest("base64url").slice(0, 22)}`;
  const at = await newBot("Ada"), chat = await newBot("Bo");
  await firstLook(at, owner);
  await api("PUT", "/api/subagent-groups/models", { models: [MODEL] });
  expect(allowed(owner), "the key that this owner's choice is stored under").toEqual([MODEL]);
  await api("POST", `/api/bots/${chat.botId}/messages`, { text: "Hello", threadId: chat.threadId });
  await expect.poll(() => rows(chat.threadId).length, { timeout: hostTimeout(30_000), interval: 100 }).toBe(1);

  const ended = async (more: Partial<PlannedTask> = {}) => {
    const id = running(at, owner, { selection: MODEL, ...more }, null);
    // The end of another group makes the server look at this one.
    running(chat, owner, {}, null);
    await api("POST", `/api/bots/${chat.botId}/interrupt`, { threadId: chat.threadId });
    await expect.poll(() => outcome(id), { timeout: hostTimeout(30_000), interval: 100 }).not.toBe("running");
    return outcome(id);
  };
  expect(await ended({ provider: BINDING }), "a plan made for another account").toBe("refused");
  expect(await ended(), "a plan with what the server saw at that start").toBe("done");
  await expect.poll(() => rows(at.threadId).length, { timeout: hostTimeout(10_000), interval: 100 }).toBe(1);
  expect(rows(at.threadId)[0].trigger).toEqual(rows(chat.threadId)[0].trigger);
  expect(rows(at.threadId)[0].trigger).toEqual({ kind: "user", label: expect.any(String) });
}, hostTimeout(120_000));

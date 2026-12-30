// Which chats of a Cloud get skills, read from what the engine was started with: a team's Cloud withholds them from work that
// came in from outside and from the chat it reached, My Cloud only from a chat a guest left behind.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { markLeftBehind } from "./testing/cloud-left-behind.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Ask = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
type Bot = { id: string; threadId: string };

const turns = mkdtempSync(join(tmpdir(), "seira-cloud-skills-"));
const engine = `process.env.FAKE_CLAUDE_DUMP_DIR = ${JSON.stringify(turns)};`;
const SKILLS = { listed: true, confined: false, commandsOff: false };
const NO_SKILLS = { listed: false, confined: true, commandsOff: true, ownSkill: false };
let fx: CloudSendFixture;

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-${randomBytes(8).toString("hex")}`, cloudEngine: engine, team: { id: "team-acme-1", name: "Acme", engine } });
}, hostTimeout(180_000));
afterAll(async () => {
  await fx?.close?.();
  await removeTempDir(turns);
});

async function makeBot(ask: Ask, more: Record<string, unknown> = {}): Promise<Bot> {
  const { bot } = (await ask("POST", "/api/bots", { name: "Scout", ...more })).body;
  // Claude Code refuses Full access where the server runs as root.
  expect((await ask("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask", applyToAllThreads: true })).status).toBe(200);
  const text = "---\nname: weekly-digest\ndescription: Write the digest.\n---\n\nWrite the digest.\n";
  expect((await ask("POST", `/api/bots/${bot.id}/skill-template`, { name: "weekly-digest", description: "Write the digest.", source: "local:test", enabled: true, text })).status).toBe(201);
  return bot;
}

async function say(ask: Ask, bot: Bot, threadId: string, text: string) {
  expect((await ask("POST", `/api/bots/${bot.id}/messages`, { text, threadId })).status).toBe(202);
}

async function deliver(ask: Ask, base: string, bot: Bot, text: string): Promise<string> {
  const { webhook, credential } = (await ask("POST", "/api/webhooks", { name: "Inbox", prompt: "Handle the event.", botId: bot.id })).body;
  const receiver = base.replace(/:(\d+)$/, (_: string, port: string) => `:${Number(port) + 1}`);
  const delivered = await fetch(`${receiver}/hooks/${webhook.endpointId}/${encodeURIComponent(credential.secret)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
  expect(delivered.status).toBe(202);
  return webhook.id;
}

/** What the engine got for the turn with this text, once the bot is done with it. */
async function given(ask: Ask, text: string) {
  const find = () => readdirSync(turns).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(turns, name), "utf8")))
    .find((turn) => JSON.stringify(turn.prompt ?? "").includes(text));
  await expect.poll(find, { timeout: hostTimeout(40_000) }).toBeTruthy();
  await expect.poll(async () => ((await ask("GET", "/api/bots?messages=0")).body.bots as Array<{ busy?: boolean }>).some((bot) => bot.busy), { timeout: hostTimeout(30_000) }).toBe(false);
  const turn = find(), all = JSON.stringify([turn.systemPrompt, turn.argv, turn.prompt]);
  return { listed: all.includes("skill://"), confined: turn.argv.includes("--restricted"), commandsOff: turn.argv.includes("--disable-slash-commands"), ownSkill: all.includes("weekly-digest") };
}

it("a team: a member's line in a shared chat gets skills, a webhook's work and the chat it reached get none", async () => {
  const team = fx.team!;
  const member = async (email: string, role: "admin" | "member"): Promise<Ask> => {
    const token = (await team.pair({ email, role })).token!;
    return (method, path, body) => team.as(token, method, path, body);
  };
  const ada = await member("ada@acme.test", "admin"), bob = await member("bob@acme.test", "member");
  const bot = await makeBot(ada, { visibility: "everyone" });
  await say(bob, bot, bot.threadId, "bob-in-the-shared-chat");
  expect(await given(ada, "bob-in-the-shared-chat")).toMatchObject(SKILLS);
  expect(JSON.stringify((await ada("GET", `/api/threads/${bot.threadId}/messages`)).body), "others read that chat").toContain("bob-in-the-shared-chat");

  const webhookId = await deliver(ada, team.base, bot, "event-for-the-team");
  expect(await given(ada, "event-for-the-team")).toEqual(NO_SKILLS);
  const reached = ((await ada("GET", "/api/routines")).body.runs as Array<{ webhookId?: string; threadId: string }>).find((run) => run.webhookId === webhookId)!.threadId;
  await say(ada, bot, reached, "ada-in-the-chat-it-reached");
  expect(await given(ada, "ada-in-the-chat-it-reached")).toEqual(NO_SKILLS);
}, hostTimeout(180_000));

it("My Cloud: the owner's chat and a webhook's work get skills, a chat a guest left behind gets none", async () => {
  const cloud: Ask = fx.onCloud, bot = await makeBot(cloud);
  const theirs = (await cloud("POST", `/api/bots/${bot.id}/tasks`, { title: "Left behind" })).body.task.threadId as string;
  await say(cloud, bot, bot.threadId, "owner-in-an-own-chat");
  expect(await given(cloud, "owner-in-an-own-chat")).toMatchObject(SKILLS);
  await deliver(cloud, fx.cloudBase, bot, "event-for-the-owner");
  expect(await given(cloud, "event-for-the-owner")).toMatchObject(SKILLS);

  markLeftBehind(join(fx.root, "cloud", ".seira"), { threadIds: [theirs] });
  await fx.relaunch({ kill: false, cloud: {} });
  await say(cloud, bot, theirs, "owner-in-the-chat-left-behind");
  expect(await given(cloud, "owner-in-the-chat-left-behind")).toEqual(NO_SKILLS);
  await say(cloud, bot, bot.threadId, "owner-back-in-an-own-chat");
  expect(await given(cloud, "owner-back-in-an-own-chat")).toMatchObject(SKILLS);
}, hostTimeout(240_000));

// "Clear chat history" through a Team Cloud fixture with real sessions: Olive (owner) and Bob (member). No ownership is mocked.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

let fx: CloudSendFixture, team: CloudTeamFixture;
let olive = "", bob = "", botId = "", bobThread = "", oliveThread = "";

const newThread = async (token: string, title: string) => {
  const created = await team.as(token, "POST", `/api/bots/${botId}/tasks`, { title });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.task.threadId as string;
};
const trashIds = async (token: string) => ((await team.as(token, "GET", "/api/trash")).body.threads as Array<{ task: { threadId: string } }>).map((entry) => entry.task.threadId);

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-team-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-clear", name: "Acme" } });
  team = fx.team!;
  olive = (await team.pair({ email: "olive@acme.test", role: "owner" })).token!;
  bob = (await team.pair({ email: "bob@acme.test", role: "member" })).token!;
  const created = await team.as(olive, "POST", "/api/bots", { name: "Scout", visibility: "everyone" });
  botId = created.body.bot.id;
  bobThread = await newThread(bob, "Bob's notes");
  oliveThread = await newThread(olive, "Olive's notes");
  for (const [token, id] of [[bob, bobThread], [olive, oliveThread]] as const) expect((await team.as(token, "DELETE", `/api/bots/${botId}/tasks/${id}`)).status).toBe(200);
}, hostTimeout(120_000));
afterAll(async () => { await fx?.close(); });

it("refuses a member, and changes nothing", async () => {
  expect((await team.as(bob, "GET", "/api/storage/history")).status).toBe(403);
  expect((await team.as(bob, "POST", "/api/storage/history/clear", { bot: null, before: Date.now() })).status).toBe(403);
  expect((await team.as(bob, "POST", "/api/storage/history/clear", { bot: botId, before: Date.now() })).status).toBe(403);
  expect(await trashIds(bob)).toContain(bobThread);
});

it("clears the owner's own conversations and leaves a member's private one", async () => {
  const preview = await team.as(olive, "GET", `/api/storage/history?bot=${botId}`);
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  // Hers, and the bot's first conversation with its greeting.
  expect(preview.body.threads).toBe(2);
  const cleared = await team.as(olive, "POST", "/api/storage/history/clear", { bot: botId, before: preview.body.before });
  expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
  expect(cleared.body).toMatchObject({ cleared: 2, filesLeft: 0 });
  expect(await trashIds(olive)).not.toContain(oliveThread);
  expect(await trashIds(bob)).toContain(bobThread);
});

it("clears everything of a bot but a member's private conversation and the notes from it", async () => {
  const before = Date.now();
  expect((await team.as(bob, "GET", `/api/storage/bot?bot=${botId}`)).status).toBe(403);
  expect((await team.as(bob, "POST", "/api/storage/bot/clear", { bot: botId, before, name: "Scout" })).status).toBe(403);
  expect((await team.as(olive, "PUT", `/api/bots/${botId}/memory/file`, { path: "memory/notes.md", text: "vendor list\n" })).status).toBe(200);
  expect((await team.as(bob, "PUT", `/api/bots/${botId}/memory/mine/file`, { path: "memory/bob.md", text: "Bob's own\n" })).status).toBe(200);
  expect((await team.as(olive, "POST", "/api/storage/bot/clear", { bot: botId, before, name: "Other" })).status).toBe(400);

  const cleared = await team.as(olive, "POST", "/api/storage/bot/clear", { bot: botId, before, name: "Scout" });
  expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
  expect(cleared.body).toMatchObject({ memory: "cleared", filesLeft: 0 });
  expect(JSON.stringify((await team.as(olive, "GET", `/api/bots/${botId}/memory`)).body)).not.toContain("notes.md");
  expect((await team.as(bob, "GET", `/api/bots/${botId}/memory/mine/file?path=memory/bob.md`)).body.text).toBe("Bob's own\n");
  expect(await trashIds(bob)).toContain(bobThread);
  expect((await team.as(olive, "GET", "/api/bots")).body.bots.map((bot: { id: string }) => bot.id)).toContain(botId);
});

it("saves the automatic cleanup only for an admin and only at an age it offers", async () => {
  const save = (token: string, cleanupDays: unknown) => team.as(token, "PUT", "/api/config", { threads: { cleanupDays } });
  expect((await team.as(olive, "GET", "/api/config")).body.threads.cleanupDays).toBeUndefined();
  expect((await save(bob, 30)).status).toBe(403);
  expect((await save(olive, 1)).status).toBe(400);
  expect((await save(olive, 30)).body.threads.cleanupDays).toBe(30);
  expect((await team.as(olive, "GET", "/api/storage/cleanup?days=30")).body).toMatchObject({ threads: 0 });
  expect((await save(olive, null)).body.threads.cleanupDays).toBeUndefined();
});

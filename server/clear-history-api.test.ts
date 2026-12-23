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

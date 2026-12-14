// The Trash through a Team Cloud fixture with real sessions: Olive (owner), Bob and Carl (members). No ownership is mocked.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const OLIVE = { email: "olive@acme.test", role: "owner" as const };
const BOB = { email: "bob@acme.test", role: "member" as const };
const CARL = { email: "carl@acme.test", role: "member" as const };

let fx: CloudSendFixture, team: CloudTeamFixture;
let olive = "", bob = "", carl = "";
let botId = "";
let bobThread = "";

const trashIds = async (token: string) => {
  const answer = await team.as(token, "GET", "/api/trash");
  expect(answer.status).toBe(200);
  return (answer.body.threads as Array<{ task: { threadId: string } }>).map((entry) => entry.task.threadId);
};
const newThread = async (token: string, title: string) => {
  const created = await team.as(token, "POST", `/api/bots/${botId}/tasks`, { title });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.task.threadId as string;
};
const trash = async (token: string, threadId: string) => {
  const answer = await team.as(token, "DELETE", `/api/bots/${botId}/tasks/${threadId}`);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
};

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-team-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-trash", name: "Acme" } });
  team = fx.team!;
  olive = (await team.pair(OLIVE)).token!;
  bob = (await team.pair(BOB)).token!;
  carl = (await team.pair(CARL)).token!;
  const created = await team.as(olive, "POST", "/api/bots", { name: "Scout", visibility: "everyone" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  botId = created.body.bot.id;
  bobThread = await newThread(bob, "Bob's notes");
  await trash(bob, bobThread);
}, hostTimeout(120_000));

afterAll(async () => {
  await fx?.close();
});

it("lists a trashed thread for its owner only", async () => {
  expect(await trashIds(bob)).toContain(bobThread);
  expect(await trashIds(carl)).not.toContain(bobThread);
});

it("refuses a second member on restore and permanent removal, and changes nothing", async () => {
  const restore = await team.as(carl, "POST", `/api/bots/${botId}/tasks/${bobThread}/restore`);
  expect([403, 404]).toContain(restore.status);
  const permanent = await team.as(carl, "DELETE", `/api/bots/${botId}/tasks/${bobThread}/permanent`);
  expect([403, 404]).toContain(permanent.status);
  expect(await trashIds(bob)).toContain(bobThread);
});

it("lets the owner of the thread restore it and then remove it for good", async () => {
  const restored = await team.as(bob, "POST", `/api/bots/${botId}/tasks/${bobThread}/restore`);
  expect(restored.status, JSON.stringify(restored.body)).toBe(200);
  expect(restored.body.task.threadId).toBe(bobThread);
  expect(await trashIds(bob)).not.toContain(bobThread);

  await trash(bob, bobThread);
  expect(await trashIds(bob)).toContain(bobThread);
  const removed = await team.as(bob, "DELETE", `/api/bots/${botId}/tasks/${bobThread}/permanent`);
  expect(removed.status, JSON.stringify(removed.body)).toBe(200);
  expect(await trashIds(bob)).not.toContain(bobThread);
  expect((await team.as(bob, "POST", `/api/bots/${botId}/tasks/${bobThread}/restore`)).status).toBe(404);
});

it("refuses Bob on a thread that Carl trashed", async () => {
  const carlThread = await newThread(carl, "Carl's notes");
  await trash(carl, carlThread);
  expect(await trashIds(carl)).toContain(carlThread);
  expect(await trashIds(bob)).not.toContain(carlThread);
  expect([403, 404]).toContain((await team.as(bob, "POST", `/api/bots/${botId}/tasks/${carlThread}/restore`)).status);
  expect([403, 404]).toContain((await team.as(bob, "DELETE", `/api/bots/${botId}/tasks/${carlThread}/permanent`)).status);
  expect(await trashIds(carl)).toContain(carlThread);
});

it("refuses a bot's own turn bearer on every Trash route", async () => {
  const threadId = await newThread(bob, "Bob's second notes");
  await trash(bob, threadId);
  const live = await newThread(bob, "Bob's live notes");
  const bearer = await team.capability(botId, live);
  for (const [method, path] of [["GET", "/api/trash"], ["POST", `/api/bots/${botId}/tasks/${threadId}/restore`], ["DELETE", `/api/bots/${botId}/tasks/${threadId}/permanent`]] as const) {
    const answer = await team.as(bearer, method, path);
    expect([401, 403, 404], `${method} ${path}`).toContain(answer.status);
  }
  expect(await trashIds(bob)).toContain(threadId);
});

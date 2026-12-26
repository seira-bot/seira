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

it("shows and restores on a member's phone only their own conversations, of a bot and of a room", async () => {
  const code = await team.as(bob, "POST", "/api/team/phone-pairing", {});
  expect(code.status, JSON.stringify(code.body)).toBe(200);
  const redeemed = await fetch(`${team.base}/api/auth/pair`, { method: "POST", headers: { ...fx.edge, "content-type": "application/json" }, body: JSON.stringify({ code: code.body.code, label: "Bob's phone" }) });
  const phone = ((await redeemed.json()) as { token: string }).token;
  const newRoom = async (token: string, name: string) => {
    const made = await team.as(token, "POST", "/api/groups", { name, memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body.group.id as string;
  };
  const rooms = { bob: await newRoom(bob, "Bob's room"), carl: await newRoom(carl, "Carl's room") };
  const deleted: Record<string, string> = {};
  for (const [who, token] of [["bob", bob], ["carl", carl]] as const) {
    for (const [kind, base] of [["bot", `/api/bots/${botId}`], ["room", `/api/groups/${rooms[who]}`]] as const) {
      const made = await team.as(token, "POST", `${base}/tasks`, { title: `${who} ${kind}` });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const task = `${base}/tasks/${made.body.task.threadId}`;
      expect((await team.as(token, "DELETE", task)).status).toBe(200);
      deleted[`${who} ${kind}`] = task;
    }
  }
  const titles = async (token: string) => ((await team.as(token, "GET", "/api/trash")).body.threads as Array<{ kind: string; task: { title: string } }>).map((entry) => `${entry.kind}: ${entry.task.title}`);
  expect(await titles(phone)).toEqual(await titles(bob));
  expect(await titles(phone)).toEqual(expect.arrayContaining(["bot: bob bot", "room: bob room"]));
  expect((await titles(phone)).join()).not.toContain("carl");
  for (const kind of ["bot", "room"]) {
    expect([403, 404], kind).toContain((await team.as(phone, "POST", `${deleted[`carl ${kind}`]}/restore`)).status);
    const restored = await team.as(phone, "POST", `${deleted[`bob ${kind}`]}/restore`);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.task.title).toBe(`bob ${kind}`);
    expect(JSON.stringify(restored.body)).not.toContain("carl ");
  }
  expect((await titles(phone)).join()).not.toMatch(/bob (?:bot|room)/);
  expect(await titles(carl)).toEqual(expect.arrayContaining(["bot: carl bot", "room: carl room"]));
});

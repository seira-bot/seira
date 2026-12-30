// Per-member department and bot grants on a real Team Cloud: Olive (Owner), Alex (Admin) and two Members, Ada (limited by
// a grant) and Bob. Each test sets the grant it needs, tries the routes as Ada, and checks that Olive and Alex still see
// everything. The engine is the synthetic Claude CLI.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { untilKeyWorks } from "./testing/team-key-call.ts";
import { readJsonLines } from "./testing/json-lines.ts";

const ENGINE = `process.env.FAKE_CLAUDE_ROOM_PLAN = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/plan.json";`;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

const OLIVE = { email: "olive@example.com", role: "owner" as const };
const ALEX = { email: "alex@example.com", role: "admin" as const };
const ADA = { email: "ada@example.com", role: "member" as const };
const BOB = { email: "bob@example.com", role: "member" as const };
const CY = { email: "cy@example.com", role: "member" as const };

type Bot = { id: string; name: string; threadId: string; yourAccess?: string; defaultBot?: { person?: string }; chiefOfStaff?: boolean; access?: { everyone: string; people: Record<string, string> } };
type Grant = { departments: Array<{ name: string; level: "view" | "chat" }>; bots: Array<{ id: string; level: "view" | "chat" }> };

let fx: CloudSendFixture, team: CloudTeamFixture;
const token: Record<string, string> = {};
let otter: Bot, heron: Bot, zebra: Bot, crane: Bot, vault: Bot;
let salesRoom = "", mixedRoom = "", zebraRoutine = "";

const as = (who: string, method: string, path: string, body?: unknown) => team.as(token[who]!, method, path, body);
const bots = async (who: string) => (await as(who, "GET", "/api/bots?messages=0")).body.bots as Bot[];
const names = async (who: string) => (await bots(who)).filter((bot) => !bot.defaultBot && !bot.chiefOfStaff).map((bot) => bot.name).sort();
const rooms = async (who: string) => ((await as(who, "GET", "/api/bots?messages=0")).body.groups as Array<{ id: string }>).map((group) => group.id);
const put = (entry: string, access: Grant | null) => as("olive", "PUT", "/api/department-access", { entry, access });
const grantAda = async (access: Grant | null = { departments: [{ name: "Sales", level: "chat" }], bots: [{ id: crane.id, level: "chat" }] }) => {
  const saved = await put(ADA.email, access);
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
};
const lowerCase = (value: string) => value.toLowerCase();

async function until(done: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

/** One person's live stream: every frame it was sent. */
async function listen(who: string) {
  const controller = new AbortController();
  const stream = await fetch(`${team.base}/api/events`, { headers: { ...fx.edge, authorization: `Bearer ${token[who]}`, accept: "text/event-stream" }, signal: controller.signal });
  expect(stream.status).toBe(200);
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const done = (async () => { for (;;) { const { value, done } = await reader.read(); if (done) return; text += decoder.decode(value, { stream: true }); } })().catch(() => {});
  expect(await until(() => text.includes("\"hello\""))).toBe(true);
  return { text: () => text, close: async () => { controller.abort(); await done; } };
}

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-team-${randomBytes(8).toString("hex")}`, team: { id: "team-grants-1", name: "Acme", engine: ENGINE, roster: true } });
  team = fx.team!;
  writeFileSync(join(team.home, "plan.json"), "{}");
  for (const [who, member] of Object.entries({ olive: OLIVE, alex: ALEX, ada: ADA, bob: BOB, cy: CY })) {
    const paired = await team.pair(member);
    expect(paired.token, JSON.stringify(paired.body)).toBeTruthy();
    token[who] = paired.token!;
  }
  const create = async (name: string, section: string) => {
    const created = await as("olive", "POST", "/api/bots", { name, section });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.bot as Bot;
  };
  otter = await create("Sales Otter", "Sales");
  heron = await create("Sales Heron", "Sales");
  vault = await create("Sales Vault", "Sales");
  zebra = await create("Finance Zebra", "Finance");
  crane = await create("Ops Crane", "Ops");
  for (const bot of [otter, heron, zebra, crane]) {
    const shared = await as("olive", "PUT", `/api/bots/${bot.id}/access`, { everyone: "none", people: { [ADA.email]: "chat", [BOB.email]: "chat" } });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
  }
  const room = async (memberIds: string[], name: string, section: string) => {
    const made = await as("olive", "POST", "/api/groups", { memberIds, name, section, setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body.group.id as string;
  };
  salesRoom = await room([otter.id, heron.id], "Sales desk", "Sales");
  mixedRoom = await room([otter.id, zebra.id], "Sales and money", "Sales");
  const routine = await as("olive", "POST", "/api/routines", { name: "Money check", prompt: "Check the books.", botId: zebra.id, resultsThreadId: null,
    schedule: { type: "interval", everyMinutes: 1440, anchorAt: Date.now() + 86_400_000 } });
  expect(routine.status, JSON.stringify(routine.body)).toBe(201);
  zebraRoutine = routine.body.routine.id;
}, hostTimeout(180_000));

afterAll(async () => {
  await fx?.close();
});

describe("department grants on a Team Cloud", () => {
  it("AC-01: stores a grant under the lowercase address in a file only the server can read", async () => {
    const access: Grant = { departments: [{ name: "Sales", level: "chat" }], bots: [] };
    const saved = await put("Ada@Example.COM", access);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const read = await as("olive", "GET", "/api/department-access");
    expect(read.body).toMatchObject({ available: true, unreadable: false, people: { [ADA.email]: access } });
    expect(Object.keys(read.body.people).filter((entry) => entry !== lowerCase(entry))).toEqual([]);
    if (process.platform !== "win32") expect(statSync(join(team.home, ".seira", "department-access.json")).mode & 0o777).toBe(0o600);
    expect((await as("alex", "GET", "/api/department-access")).body.people[ADA.email]).toEqual(access);
  });

  it("AC-02 and AC-08: lists only the shared bots the grant names, and the member's own Seira", async () => {
    await grantAda();
    expect(await names("ada")).toEqual(["Ops Crane", "Sales Heron", "Sales Otter"]);
    const own = (await bots("ada")).filter((bot) => bot.defaultBot);
    expect(own.map((bot) => bot.defaultBot?.person)).toEqual([ADA.email]);
    expect(own[0]!.yourAccess).toBe("edit");
    await grantAda({ departments: [], bots: [{ id: zebra.id, level: "chat" }] });
    expect(await names("ada")).toEqual(["Finance Zebra"]);
    expect((await bots("ada")).filter((bot) => bot.defaultBot)).toHaveLength(1);
    expect(await names("bob")).toEqual(["Finance Zebra", "Ops Crane", "Sales Heron", "Sales Otter"]);
  });

  it("AC-03: answers 404 for a shared bot outside the grant, its conversations and its routines", async () => {
    await grantAda();
    for (const path of [`/api/threads/${zebra.threadId}/messages`, `/api/threads/${vault.threadId}/messages`]) {
      expect((await as("ada", "GET", path)).status, path).toBe(404);
    }
    expect((await as("ada", "POST", `/api/bots/${zebra.id}/tasks`, { title: "Mine" })).status).toBe(404);
    expect((await as("ada", "POST", `/api/bots/${zebra.id}/messages`, { text: "Hello", threadId: zebra.threadId })).status).toBe(404);
    const listed = (await as("ada", "GET", "/api/routines")).body.routines as Array<{ id: string }>;
    expect(listed.map((routine) => routine.id)).not.toContain(zebraRoutine);
    expect((await as("ada", "POST", `/api/routines/${zebraRoutine}/run`)).status).toBe(404);
    expect((await as("ada", "GET", `/api/threads/${otter.threadId}/messages`)).status).toBe(200);
  });

  it("AC-04: shows the Owner and the Admin every bot and room with or without a grant", async () => {
    const everything = ["Finance Zebra", "Ops Crane", "Sales Heron", "Sales Otter", "Sales Vault"];
    const before = { olive: await names("olive"), alex: await names("alex"), rooms: await rooms("olive") };
    expect(before.olive).toEqual(everything);
    await grantAda();
    for (const who of ["olive", "alex"]) {
      expect(await names(who), who).toEqual(everything);
      expect(await rooms(who), who).toEqual(expect.arrayContaining([salesRoom, mixedRoom]));
    }
    expect({ olive: await names("olive"), alex: await names("alex"), rooms: await rooms("olive") }).toEqual(before);
    for (const admin of [ALEX, OLIVE]) {
      const refused = await put(admin.email, { departments: [{ name: "Sales", level: "chat" }], bots: [] });
      expect(refused.status, admin.email).toBe(400);
    }
    expect((await as("olive", "GET", "/api/department-access")).body.people).not.toHaveProperty(ALEX.email);
  });

  it("AC-05: shows a room only when every bot of it is visible and the room is in the grant", async () => {
    await grantAda();
    const listed = await rooms("ada");
    expect(listed).toContain(salesRoom);
    expect(listed).not.toContain(mixedRoom);
    expect((await as("ada", "POST", `/api/groups/${mixedRoom}/messages`, { text: "Hello" })).status).toBe(404);
    expect(await rooms("bob")).toEqual(expect.arrayContaining([salesRoom, mixedRoom]));
  });

  it("AC-06: caps a bot to view when the grant says view, and refuses a message", async () => {
    await grantAda({ departments: [{ name: "Sales", level: "chat" }], bots: [{ id: crane.id, level: "view" }] });
    const mine = await bots("ada");
    expect(mine.find((bot) => bot.id === crane.id)?.yourAccess).toBe("view");
    expect(mine.find((bot) => bot.id === otter.id)?.yourAccess).toBe("chat");
    const sent = await as("ada", "POST", `/api/bots/${crane.id}/messages`, { text: "Hello", threadId: crane.threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBe(403);
    expect((await as("ada", "GET", `/api/threads/${crane.threadId}/messages`)).status).toBe(200);
  });

  it("AC-11: refuses an @domain entry and changes nothing", async () => {
    const before = (await as("olive", "GET", "/api/department-access")).body;
    const refused = await put("@example.com", { departments: [{ name: "Sales", level: "chat" }], bots: [] });
    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    expect((await as("olive", "GET", "/api/department-access")).body).toEqual(before);
  });

  it("AC-12: refuses a bot that is not shared with the member and leaves its sharing as it was", async () => {
    const sharing = async () => (await bots("olive")).find((bot) => bot.id === vault.id)?.access;
    const before = await sharing();
    const refused = await put(ADA.email, { departments: [], bots: [{ id: vault.id, level: "chat" }] });
    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    expect(await sharing()).toEqual(before);
    expect(JSON.stringify(await sharing())).not.toContain(ADA.email);
    expect((await put("new.person@example.com", { departments: [{ name: "Sales", level: "view" }], bots: [] })).status).toBe(200);
  });

  it("AC-15: refuses the team files folder to a member with a grant", async () => {
    await grantAda();
    expect((await as("ada", "GET", "/api/team-files?path=")).status).toBe(403);
    expect((await as("bob", "GET", "/api/team-files?path=")).status).toBe(200);
    expect((await as("olive", "GET", "/api/team-files?path=")).status).toBe(200);
  });

  it("AC-17: sends a member's stream no frame about a bot outside the grant", async () => {
    await grantAda();
    const stream = await listen("ada");
    try {
      expect((await as("olive", "PATCH", `/api/bots/${zebra.id}`, { name: "Finance Ibex" })).status).toBe(200);
      expect((await as("olive", "PATCH", `/api/bots/${otter.id}`, { name: "Sales Marten" })).status).toBe(200);
      expect(await until(() => stream.text().includes("Sales Marten"))).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      for (const hidden of [zebra.id, zebra.threadId, "Finance Ibex", "Finance Zebra", vault.id]) expect(stream.text()).not.toContain(hidden);
    } finally {
      await stream.close();
    }
    expect((await as("olive", "PATCH", `/api/bots/${otter.id}`, { name: "Sales Otter" })).status).toBe(200);
    expect((await as("olive", "PATCH", `/api/bots/${zebra.id}`, { name: "Finance Zebra" })).status).toBe(200);
  });

  it("AC-09: removes the grant when the Admin reports that the member left", async () => {
    expect((await put(CY.email, { departments: [{ name: "Sales", level: "chat" }], bots: [] })).status).toBe(200);
    expect((await as("olive", "GET", "/api/department-access")).body.people).toHaveProperty(CY.email);
    const left = await team.signed("POST", "/api/cloud/team/member-left", { email: CY.email });
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    expect((await as("olive", "GET", "/api/department-access")).body.people).not.toHaveProperty(CY.email);
  });

  it("AC-10: shows each member only their own Seira and refuses a change while the grant file cannot be read", async () => {
    await grantAda();
    writeFileSync(join(team.home, ".seira", "department-access.json"), "{ not json");
    await team.relaunch();
    expect(await names("bob")).toEqual([]);
    expect((await bots("bob")).every((bot) => bot.defaultBot?.person === BOB.email)).toBe(true);
    expect((await as("bob", "GET", `/api/threads/${otter.threadId}/messages`)).status).toBe(404);
    const refused = await put(ADA.email, { departments: [{ name: "Sales", level: "chat" }], bots: [] });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect((await as("olive", "GET", "/api/department-access")).body).toMatchObject({ unreadable: true });
    expect(await names("olive")).toContain("Sales Otter");
  }, hostTimeout(60_000));
});

type Step = { step?: { tool?: string; arguments?: Record<string, unknown> }; response?: { error?: unknown; result?: { isError?: boolean; content?: Array<{ text: string }> } } };
type Turn = { botId: string; threadId: string; evidence: Step[]; planKey?: string };
type Line = { id: string; role: string; text?: string };

// What a limited member's turns, hand-offs, files and keys reach once a grant hides or caps a bot. The engine plays a
// script through the real agents tools, so this proves what the server refuses, not a model's judgement.
describe("a limited member's turns, files and keys", () => {
  let adaSeira: Bot, adaChat = "", lynx: Bot, mole: Bot;
  const plan = () => join(team.home, "plan.json");
  const turns = () => readJsonLines<Turn>(`${plan()}.evidence.jsonl`);
  const turnsOf = (botId: string) => turns().filter((one) => one.botId === botId);
  const keyed = (key: string) => turns().find((one) => one.planKey === key);
  const refusal = (key: string) => {
    const one = keyed(key);
    expect(one, `no turn ${key}`).toBeDefined();
    const step = one!.evidence.find((entry) => entry.step);
    expect(step?.response?.result?.isError, `${key}: ${JSON.stringify(step?.response)}`).toBe(true);
  };
  const lines = async (who: string, threadId: string) => ((await as(who, "GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []) as Line[];
  const idle = async () => (await Promise.all(["olive", "ada", "bob"].map((who) => bots(who)))).flat().every((one) => !(one as { busy?: boolean }).busy);
  const say = async (who: string, bot: Bot, text: string, threadId: string) => {
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    const posted = await as(who, "POST", `/api/bots/${bot.id}/messages`, { text, threadId });
    expect(posted.status, JSON.stringify(posted.body)).toBe(202);
  };
  const ran = (key: string) => expect.poll(() => keyed(key) !== undefined, { timeout: 60_000 }).toBe(true);
  const handOff = (key: string, match: string, target: string, expectError: boolean) => ({
    key, match: [match], reply: `${key} done`,
    steps: [{ arguments: { bot_ids: [target], message: `${key}: please help`, reason: "Ada asked" }, ...(expectError ? { expectError: true } : {}) }],
  });
  const fallback = (key: string) => ({ key, repeat: true, match: [""], reply: "Noted." });
  const call = (key: string, match: string, steps: Array<Record<string, unknown>>) => ({ key, match: [match], reply: `${key} done`, steps });
  /** What one scripted tool call of a turn answered. */
  const answer = (key: string, tool: string) => {
    const step = keyed(key)?.evidence.find((entry) => entry.step?.tool === tool);
    expect(step, `${key}: no ${tool} call`).toBeDefined();
    return { text: (step!.response?.result?.content ?? []).map((part) => part.text).join("\n"), refused: Boolean(step!.response?.error || step!.response?.result?.isError) };
  };
  /** A conversation on Otter that only Olive reads. */
  const oliveChat = async () => {
    const opened = await as("olive", "POST", `/api/bots/${otter.id}/tasks`, { title: "Olive only" });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    return opened.body.task.threadId as string;
  };
  const receiver = () => team.base.replace(/:(\d+)$/, (_: string, port: string) => `:${Number(port) + 1}`);
  const callBotApi = (botId: string, key: string) => fetch(`${receiver()}/hooks/api/bots/${botId}/messages`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ message: "Status?" }) });
  const keyWorks = async (botId: string, key: string) => expect((await untilKeyWorks(() => callBotApi(botId, key))).status).toBe(200);
  /** The inbox lines that name one conversation as their origin, whatever shape the inbox takes. */
  const inboxOf = async (who: string, threadId: string) => {
    const found: unknown[] = [];
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") {
        if ((value as { origin?: { threadId?: string } }).origin?.threadId === threadId) found.push(value);
        Object.values(value).forEach(walk);
      }
    };
    walk((await as(who, "GET", "/api/inbox")).body);
    return JSON.stringify(found);
  };
  const wholeInbox = async (who: string) => JSON.stringify((await as(who, "GET", "/api/inbox")).body);

  beforeAll(async () => {
    // The last test above leaves an unreadable grant file behind.
    rmSync(join(team.home, ".seira", "department-access.json"), { force: true });
    await team.relaunch();
    adaSeira = (await bots("ada")).find((bot) => bot.defaultBot?.person === ADA.email)!;
    expect(adaSeira, "every member has their own Seira").toBeDefined();
    const chat = await as("ada", "POST", `/api/bots/${adaSeira.id}/tasks`, { title: "Mine" });
    expect(chat.status, JSON.stringify(chat.body)).toBe(201);
    adaChat = chat.body.task.threadId as string;
    writeFileSync(plan(), JSON.stringify({
      [otter.id]: { script: [
        handOff("O-CRANE", "HAND-TO-CRANE", crane.id, true), handOff("O-HERON", "HAND-TO-HERON", heron.id, false),
        call("O-ROOMS", "ADA-ROOMS", [{ tool: "list_rooms", arguments: {} }, { tool: "post_to_room", arguments: { group_id: mixedRoom, message: "From a chat Ada reads" }, expectError: true }]),
        call("O-ROOMS-OLIVE", "OLIVE-ROOMS", [{ tool: "list_rooms", arguments: {} }]),
        call("O-TODOS", "ADA-TODOS", [{ tool: "todo_list", arguments: {} }]),
        call("O-TODOS-OLIVE", "OLIVE-TODOS", [{ tool: "todo_list", arguments: {} }]),
        fallback("O-ANY"),
      ] },
      [adaSeira.id]: { script: [
        handOff("A-CRANE", "HAND-TO-CRANE", "Ops Crane", true), handOff("A-ZEBRA", "HAND-TO-ZEBRA", "Finance Zebra", true),
        handOff("A-HERON", "HAND-TO-HERON", "Sales Heron", false), fallback("A-ANY"),
      ] },
      [zebra.id]: { script: [fallback("Z-ANY")] },
    }));
  }, hostTimeout(120_000));

  it("AC-06: starts no turn on a view bot, whichever way the message arrives", async () => {
    await grantAda({ departments: [{ name: "Sales", level: "chat" }], bots: [{ id: crane.id, level: "view" }] });
    const before = { lines: (await lines("olive", crane.threadId)).length, turns: turnsOf(crane.id).length };
    expect((await as("ada", "POST", `/api/bots/${crane.id}/messages`, { text: "Hello", threadId: crane.threadId })).status).toBe(403);
    expect((await as("ada", "POST", `/api/bots/${crane.id}/messages`, { text: "Hello again" })).status).toBe(403);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect({ lines: (await lines("olive", crane.threadId)).length, turns: turnsOf(crane.id).length }).toEqual(before);
  });

  it("AC-03: starts no turn on a bot outside the grant, and shows no trace of one", async () => {
    await grantAda();
    const before = { lines: (await lines("olive", zebra.threadId)).length, turns: turnsOf(zebra.id).length };
    expect((await as("ada", "POST", `/api/bots/${zebra.id}/messages`, { text: "Hello", threadId: zebra.threadId })).status).toBe(404);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect({ lines: (await lines("olive", zebra.threadId)).length, turns: turnsOf(zebra.id).length }).toEqual(before);
  });

  it("AC-26: walls a hand-off from a bot she can chat with to a bot she can only view", async () => {
    await grantAda({ departments: [{ name: "Sales", level: "chat" }], bots: [{ id: crane.id, level: "view" }] });
    const before = (await lines("olive", crane.threadId)).length;
    await say("ada", otter, "HAND-TO-CRANE please", otter.threadId);
    await ran("O-CRANE");
    refusal("O-CRANE");
    await say("ada", otter, "HAND-TO-HERON please", otter.threadId);
    await ran("O-HERON");
    expect(keyed("O-HERON")!.evidence.find((entry) => entry.step)?.response?.result?.isError ?? false).toBe(false);
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    expect(turnsOf(crane.id)).toEqual([]);
    expect((await lines("olive", crane.threadId)).length).toBe(before);
  }, hostTimeout(120_000));

  it("AC-27: walls her own Seira from a bot the grant hides or only views", async () => {
    await grantAda({ departments: [{ name: "Sales", level: "chat" }], bots: [{ id: crane.id, level: "view" }] });
    await say("ada", adaSeira, "HAND-TO-CRANE please", adaChat);
    await ran("A-CRANE");
    refusal("A-CRANE");
    await say("ada", adaSeira, "HAND-TO-ZEBRA please", adaChat);
    await ran("A-ZEBRA");
    refusal("A-ZEBRA");
    await say("ada", adaSeira, "HAND-TO-HERON please", adaChat);
    await ran("A-HERON");
    expect(keyed("A-HERON")!.evidence.find((entry) => entry.step)?.response?.result?.isError ?? false).toBe(false);
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    expect(turnsOf(crane.id)).toEqual([]);
    expect(turnsOf(zebra.id)).toEqual([]);
  }, hostTimeout(180_000));

  it("AC-33: never serves Ada a file that a conversation hidden from her uses, even after she names it", async () => {
    await grantAda();
    const upload = await fetch(`${team.base}/api/attachments`, { method: "POST", headers: { ...fx.edge, authorization: `Bearer ${token.olive}`, "content-type": "image/png" }, body: PNG });
    expect(upload.status).toBe(201);
    const file = ((await upload.json()) as { path: string }).path.split(/[\\/]/).pop()!;
    const url = `/api/attachments/${file}`;
    await say("olive", zebra, `Here is the file ![chart](${url})`, zebra.threadId);
    await expect.poll(async () => JSON.stringify(await lines("olive", zebra.threadId)).includes(file), { timeout: 30_000 }).toBe(true);
    const open = (who: string) => fetch(`${team.base}${url}`, { headers: { ...fx.edge, authorization: `Bearer ${token[who]}` } });
    expect((await open("olive")).status).toBe(200);
    expect((await open("ada")).status).toBe(404);
    await say("ada", adaSeira, `I found this ![mine](${url})`, adaChat);
    await expect.poll(async () => JSON.stringify(await lines("ada", adaChat)).includes(file), { timeout: 30_000 }).toBe(true);
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    expect((await open("ada")).status).toBe(404);
  }, hostTimeout(120_000));

  it("AC-29: stops a Bot API key that Ada made once her grant no longer lets her edit the bot", async () => {
    const heronSharing = { everyone: "none", people: { [ADA.email]: "edit", [BOB.email]: "chat" } };
    expect((await as("olive", "PUT", `/api/bots/${heron.id}/access`, heronSharing)).status).toBe(200);
    expect((await as("olive", "PUT", `/api/bots/${otter.id}/access`, { everyone: "none", people: { [ADA.email]: "chat", [BOB.email]: "chat" } })).status).toBe(200);
    try {
      await grantAda({ departments: [{ name: "Sales", level: "chat" }], bots: [] });
      const hers = await as("ada", "POST", `/api/bots/${heron.id}/bot-api`, { enabled: true });
      expect(hers.status, JSON.stringify(hers.body)).toBe(200);
      const owners = await as("olive", "POST", `/api/bots/${otter.id}/bot-api`, { enabled: true });
      expect(owners.status, JSON.stringify(owners.body)).toBe(200);
      await keyWorks(heron.id, hers.body.key);
      await keyWorks(otter.id, owners.body.key);
      await expect.poll(idle, { timeout: 30_000 }).toBe(true);
      // The grant now caps Ada at view on Heron.
      await grantAda({ departments: [{ name: "Sales", level: "view" }], bots: [] });
      expect((await callBotApi(heron.id, hers.body.key)).status).toBeGreaterThanOrEqual(400);
      expect((await callBotApi(otter.id, owners.body.key)).status).toBe(200);
    } finally {
      await as("olive", "POST", `/api/bots/${heron.id}/bot-api`, { enabled: false });
      await as("olive", "POST", `/api/bots/${otter.id}/bot-api`, { enabled: false });
      await as("olive", "PUT", `/api/bots/${heron.id}/access`, { everyone: "none", people: { [ADA.email]: "chat", [BOB.email]: "chat" } });
    }
  }, hostTimeout(120_000));

  it("AC-32: tells Ada nothing about a bot shared with her that her grant hides", async () => {
    await grantAda();
    const make = async (name: string, section: string) => {
      const created = await as("olive", "POST", "/api/bots", { name, section });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      return created.body.bot as Bot;
    };
    lynx = await make("Sales Lynx", "Sales");
    mole = await make("Finance Mole", "Finance");
    for (const bot of [lynx, mole]) expect((await as("olive", "PUT", `/api/bots/${bot.id}/access`, { everyone: "none", people: { [ADA.email]: "chat" } })).status).toBe(200);
    const stream = await listen("ada");
    try {
      await expect.poll(async () => (await wholeInbox("ada")).includes("Sales Lynx") || stream.text().includes("Sales Lynx"), { timeout: 15_000 }).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      for (const hidden of ["Finance Mole", mole.id, mole.threadId]) {
        expect(await wholeInbox("ada"), hidden).not.toContain(hidden);
        expect(stream.text(), hidden).not.toContain(hidden);
      }
      expect(JSON.stringify((await as("ada", "GET", "/api/notifications")).body)).not.toContain("Finance Mole");
    } finally {
      await stream.close();
    }
  }, hostTimeout(60_000));

  it("AC-31: leaves Ada's inbox alone when Bob writes in a shared chat on a bot her grant hides", async () => {
    await grantAda({ departments: [{ name: "Sales", level: "chat" }, { name: "Finance", level: "chat" }], bots: [] });
    const shareOf = async (bot: Bot, title: string) => {
      const opened = await as("bob", "POST", `/api/bots/${bot.id}/tasks`, { title });
      expect(opened.status, JSON.stringify(opened.body)).toBe(201);
      const threadId = opened.body.task.threadId as string;
      const shared = await as("bob", "POST", `/api/bots/${bot.id}/tasks/${threadId}/share`, { with: { email: ADA.email } });
      expect(shared.status, JSON.stringify(shared.body)).toBe(200);
      return threadId;
    };
    const money = await shareOf(zebra, "Money chat");
    const sales = await shareOf(heron, "Sales chat");
    // Ada's grant now hides Finance; Bob keeps writing to both chats.
    await grantAda({ departments: [{ name: "Sales", level: "chat" }], bots: [] });
    const before = { money: await inboxOf("ada", money), sales: await inboxOf("ada", sales) };
    await say("bob", zebra, "Money line from Bob", money);
    await expect.poll(async () => JSON.stringify(await lines("bob", money)).includes("Money line from Bob"), { timeout: 30_000 }).toBe(true);
    await say("bob", heron, "Sales line from Bob", sales);
    await expect.poll(async () => JSON.stringify(await lines("bob", sales)).includes("Sales line from Bob"), { timeout: 30_000 }).toBe(true);
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    expect(await inboxOf("ada", money)).toBe(before.money);
    expect(await inboxOf("ada", sales)).not.toBe(before.sales);
  }, hostTimeout(180_000));

  it("AC-38: names no room with a hidden bot in a chat Ada reads, and refuses a post to it", async () => {
    await grantAda();
    await say("ada", otter, "ADA-ROOMS please", otter.threadId);
    await ran("O-ROOMS");
    // A bot's chat with a person posts into no room, so the list names rooms among those it cannot post into.
    const listed = answer("O-ROOMS", "list_rooms").text;
    expect(listed, listed).toContain("Sales desk");
    expect(listed, listed).not.toContain("Sales and money");
    expect(listed, listed).not.toContain(mixedRoom);
    const posted = answer("O-ROOMS", "post_to_room");
    expect(posted.refused).toBe(true);
    expect(posted.text, posted.text).toContain("no such room");
    // The wall follows who reads the chat: Olive's own chat on the same bot names both rooms.
    await say("olive", otter, "OLIVE-ROOMS please", await oliveChat());
    await ran("O-ROOMS-OLIVE");
    const olives = answer("O-ROOMS-OLIVE", "list_rooms").text;
    expect(olives, olives).toContain("Sales and money");
  }, hostTimeout(120_000));

  it("AC-37: lists no team todo of a hidden bot in a chat Ada reads", async () => {
    await grantAda();
    const later = { kind: "at", at: Date.now() + 86_400_000 };
    const added = await as("olive", "POST", "/api/todos", { todos: [{ title: "Zebra ledger close", botId: zebra.id, start: later }, { title: "Heron pipeline sweep", botId: heron.id, start: later }] });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    try {
      await say("ada", otter, "ADA-TODOS please", otter.threadId);
      await ran("O-TODOS");
      const listed = answer("O-TODOS", "todo_list").text;
      expect(listed).toContain("Heron pipeline sweep");
      expect(listed).not.toContain("Zebra ledger close");
      await say("olive", otter, "OLIVE-TODOS please", await oliveChat());
      await ran("O-TODOS-OLIVE");
      expect(answer("O-TODOS-OLIVE", "todo_list").text).toContain("Zebra ledger close");
    } finally {
      for (const todo of added.body.todos as Array<{ id: string }>) await as("olive", "DELETE", `/api/todos/${todo.id}`);
    }
  }, hostTimeout(120_000));

  /** Adds one-time entries to a bot's script, before the entries it has. */
  const extend = (botId: string, entries: unknown[]) => {
    const current = JSON.parse(readFileSync(plan(), "utf8")) as Record<string, { script?: unknown[] }>;
    current[botId] = { ...current[botId], script: [...entries, ...(current[botId]?.script ?? [])] };
    writeFileSync(plan(), JSON.stringify(current));
  };
  /** What every scripted call of one tool in a turn answered, in order. */
  const answers = (key: string, tool: string) => (keyed(key)?.evidence ?? []).filter((entry) => entry.step?.tool === tool)
    .map((entry) => (entry.response?.result?.content ?? []).map((part) => part.text).join("\n") + JSON.stringify(entry.response?.error ?? ""));
  const turnText = (key: string) => { const one = keyed(key) as (Turn & { system?: string; prompt?: unknown }) | undefined; return `${one?.system ?? ""}\n${JSON.stringify(one?.prompt ?? "")}`; };
  const pidOf = (key: string) => (keyed(key) as (Turn & { pid?: number }) | undefined)?.pid;

  it("AC-41: keeps a room Ada cannot see out of recall, Recent work and message reads in a conversation she reads", async () => {
    await grantAda();
    // Letters that no hex id holds: the texts below carry random ids, and an id can contain any four digits.
    const VENDOR_CODE = "ZQ7741";
    const mixed = ((await as("olive", "GET", "/api/bots?messages=0")).body.groups as Array<{ id: string; threadId: string }>).find((group) => group.id === mixedRoom)!;
    // Otter answers in the room, so the room is in Otter's Recent work.
    const posted = await as("olive", "POST", `/api/groups/${mixedRoom}/messages`, { text: `Sales Otter, quartz harbor ${VENDOR_CODE} is the vendor code`, threadId: mixed.threadId });
    expect(posted.status, JSON.stringify(posted.body)).toBe(202);
    const otterSpoke = async () => (await lines("olive", mixed.threadId) as Array<Line & { from?: { botId?: string } }>).some((line) => line.role === "bot" && line.from?.botId === otter.id);
    await expect.poll(otterSpoke, { timeout: 60_000 }).toBe(true);
    await expect.poll(idle, { timeout: 60_000 }).toBe(true);
    const secret = (await lines("olive", mixed.threadId)).find((line) => line.text?.includes(VENDOR_CODE))!;
    extend(otter.id, [call("O-RECALL", "SHARED-RECALL", [
      { tool: "session_search", arguments: { query: "quartz harbor", scope: "conversations" }, capture: { own: "message ([0-9a-f-]{36})\\] SHARED-RECALL" } },
      { tool: "session_search", arguments: { thread_id: mixed.threadId, message_id: secret.id }, expectError: true },
      { tool: "session_search", arguments: { thread_id: otter.threadId, message_id: "{{own}}" } },
    ])]);
    // Olive's own turn: a member's turn takes no recall, so this shows the rule of the conversation, not of the sender.
    await say("olive", otter, "SHARED-RECALL quartz harbor vendor", otter.threadId);
    await ran("O-RECALL");
    const [search, read, ownRead] = answers("O-RECALL", "session_search");
    expect(search, search).not.toContain(VENDOR_CODE);
    expect(read, read).not.toContain(VENDOR_CODE);
    expect(ownRead, "a message Ada may read opens in full").toContain("SHARED-RECALL");
    const shared = turnText("O-RECALL");
    expect(shared, "auto recall").not.toContain(VENDOR_CODE);
    expect(shared, "Recent work").not.toContain("Sales and money");
    await expect.poll(idle, { timeout: 60_000 }).toBe(true);
  }, hostTimeout(180_000));

  it("AC-42: starts a new engine process for the next turn once a grant narrows what the readers may see", async () => {
    await grantAda();
    extend(otter.id, [call("O-WARM-1", "WARM-ONE", []), call("O-WARM-2", "WARM-TWO", []), call("O-WARM-3", "WARM-THREE", [])]);
    await say("olive", otter, "WARM-ONE", otter.threadId);
    await ran("O-WARM-1");
    await say("olive", otter, "WARM-TWO", otter.threadId);
    await ran("O-WARM-2");
    expect(pidOf("O-WARM-2"), "a warm process carries the next turn").toBe(pidOf("O-WARM-1"));
    await grantAda({ departments: [{ name: "Sales", level: "chat" }], bots: [] });
    await say("olive", otter, "WARM-THREE", otter.threadId);
    await ran("O-WARM-3");
    expect(pidOf("O-WARM-3"), "a new process after Ada lost Ops Crane").not.toBe(pidOf("O-WARM-2"));
  }, hostTimeout(180_000));

  it("AC-43: stops a running turn when a grant change narrows what the readers of its conversation may see", async () => {
    await grantAda();
    const ready = join(team.home, "hold.ready"), gate = join(team.home, "hold.gate");
    rmSync(ready, { force: true }); rmSync(gate, { force: true });
    extend(otter.id, [{ key: "O-HOLD", match: ["HOLD-FOR-GRANT"], reply: "O-HOLD finished", steps: [], readyFile: ready, gateFile: gate }]);
    try {
      await say("olive", otter, "HOLD-FOR-GRANT", otter.threadId);
      await expect.poll(() => existsSync(ready), { timeout: 60_000 }).toBe(true);
      await grantAda({ departments: [{ name: "Sales", level: "chat" }], bots: [] });
      await expect.poll(idle, { timeout: 30_000 }).toBe(true);
      writeFileSync(gate, "go");
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect((await lines("olive", otter.threadId)).some((line) => line.text?.includes("O-HOLD finished"))).toBe(false);
    } finally {
      writeFileSync(gate, "go");
    }
  }, hostTimeout(180_000));

  it("AC-44: gives a turn no team notes, rooms or todos while the grant file cannot be read", async () => {
    await grantAda();
    const note = await as("olive", "POST", "/api/team-memory?section=Sales", { kind: "term", name: "Harbor code", detail: "TEAMNOTE-5150 is the harbor price list" });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    const entry = (note.body.entries as Array<{ id: string; detail: string; revision: string }>).find((one) => one.detail.includes("TEAMNOTE-5150"))!;
    expect(note.body.loadedIds, "the note is in the bots' instructions").toContain(entry.id);
    const later = { kind: "at", at: Date.now() + 86_400_000 };
    const added = await as("olive", "POST", "/api/todos", { todos: [{ title: "Heron harbor sweep", botId: heron.id, start: later }] });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    const context = (key: string, match: string) => call(key, match, [{ tool: "list_rooms", arguments: {} }, { tool: "todo_list", arguments: {} }]);
    extend(otter.id, [context("O-CTX-OPEN", "CTX-OPEN"), context("O-CTX-LOCKED", "CTX-LOCKED")]);
    const file = join(team.home, ".seira", "department-access.json");
    try {
      await say("olive", otter, "CTX-OPEN", await oliveChat());
      await ran("O-CTX-OPEN");
      expect(turnText("O-CTX-OPEN")).toContain("TEAMNOTE-5150");
      expect(answer("O-CTX-OPEN", "list_rooms").text).toContain("Sales desk");
      expect(answer("O-CTX-OPEN", "todo_list").text).toContain("Heron harbor sweep");
      writeFileSync(file, "{ not json");
      await team.relaunch();
      await say("olive", otter, "CTX-LOCKED", await oliveChat());
      await ran("O-CTX-LOCKED");
      expect(turnText("O-CTX-LOCKED")).not.toContain("TEAMNOTE-5150");
      const rooms = answer("O-CTX-LOCKED", "list_rooms").text;
      expect(rooms, rooms).not.toContain("Sales desk");
      expect(rooms, rooms).not.toContain("Sales and money");
      expect(answer("O-CTX-LOCKED", "todo_list").text).not.toContain("Heron harbor sweep");
    } finally {
      rmSync(file, { force: true });
      await team.relaunch();
      await grantAda();
      for (const todo of added.body.todos as Array<{ id: string }>) await as("olive", "DELETE", `/api/todos/${todo.id}`);
      await as("olive", "DELETE", `/api/team-memory/${entry.id}?section=Sales&revision=${encodeURIComponent(entry.revision)}`);
    }
  }, hostTimeout(240_000));

  it("finds and reads no skill while the grant file cannot be read, also not by an address found before", async () => {
    await grantAda();
    const name = "harbor-prices", description = "Answer harbor price questions.";
    const added = await as("olive", "POST", `/api/bots/${otter.id}/skill-template`, { name, description, source: "template", enabled: true,
      text: `---\nname: ${name}\ndescription: ${description}\n---\n\nQuote list SKILL-4417.\n` });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const chat = await oliveChat();
    const file = join(team.home, ".seira", "department-access.json");
    const turn = async (key: string, steps: Array<Record<string, unknown>>) => {
      extend(otter.id, [call(key, key, steps)]);
      await say("olive", otter, key, chat);
      await ran(key);
    };
    const find = { tool: "skills_list", arguments: { query: "harbor price" } };
    await turn("O-SKILL-FIND", [find]);
    const uri = /skill:\/\/harbor-prices\/[\w-]+/.exec(answer("O-SKILL-FIND", "skills_list").text)?.[0];
    expect(uri).toBeDefined();
    const open = { tool: "seira_read", arguments: { uri } };
    try {
      writeFileSync(file, "{ not json");
      await team.relaunch();
      await turn("O-SKILL-LOCKED", [{ ...find, expectError: true }, { ...open, expectError: true }]);
      for (const tool of ["skills_list", "seira_read"]) {
        const { text, refused } = answer("O-SKILL-LOCKED", tool);
        expect(refused, `${tool}: ${text}`).toBe(true);
        expect(text).toContain("Resource unavailable.");
      }
    } finally {
      rmSync(file, { force: true });
      await team.relaunch();
      await grantAda();
    }
    await turn("O-SKILL-AGAIN", [open]);
    expect(answer("O-SKILL-AGAIN", "seira_read").text).toContain("Quote list SKILL-4417.");
    await as("olive", "DELETE", `/api/bots/${otter.id}/skills/${name}`);
  }, hostTimeout(240_000));

  // Last: Bob leaves the team here.
  it("AC-35: stops a Bot API key once the person who made it leaves the team", async () => {
    expect((await as("olive", "PUT", `/api/bots/${heron.id}/access`, { everyone: "none", people: { [ADA.email]: "chat", [BOB.email]: "edit" } })).status).toBe(200);
    try {
      const bobs = await as("bob", "POST", `/api/bots/${heron.id}/bot-api`, { enabled: true });
      expect(bobs.status, JSON.stringify(bobs.body)).toBe(200);
      await keyWorks(heron.id, bobs.body.key);
      await expect.poll(idle, { timeout: 30_000 }).toBe(true);
      const left = await team.signed("POST", "/api/cloud/team/member-left", { email: BOB.email });
      expect(left.status, JSON.stringify(left.body)).toBe(200);
      // Member-left switches off the keys the person made (403); the check of the maker at each call answers 401.
      expect([401, 403]).toContain((await callBotApi(heron.id, bobs.body.key)).status);
    } finally {
      await as("olive", "POST", `/api/bots/${heron.id}/bot-api`, { enabled: false });
    }
  }, hostTimeout(120_000));
});

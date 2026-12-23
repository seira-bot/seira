import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";

import type { StorageReport } from "../../shared/storage-report.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import type { StorageBot } from "../storage-report.ts";
import { createStorageRoutes } from "./storage.ts";
import { PASS, type RouteContext } from "./table.ts";

const NOW = 1_800_000_000_000, DAY = 24 * 60 * 60 * 1000;
const BOTS: StorageBot[] = ["mine", "edits", "views", "hidden"].map((id) => ({ id, name: id.toUpperCase(), threadIds: [], sessions: [] }));
const OWNER = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
const SERVICE = { kind: "loopback", scopes: ["client"], trust: "service" } as RequestAuth;
const MEMBER = { kind: "session", scopes: ["client"], session: { id: "s" } } as unknown as RequestAuth;

function setup() {
  const measured: string[][] = [];
  const asked: Array<{ kind: string; botIds: readonly string[]; before: number }> = [];
  const recorded: unknown[] = [];
  const route = createStorageRoutes({
    bots: () => BOTS,
    sees: (auth, botId) => auth === OWNER || botId !== "hidden",
    mayManage: (auth, botId) => auth === OWNER || botId === "edits",
    now: () => NOW,
    mayClear: () => () => "yes",
    mayCleanUp: () => "yes",
    deleteRefusal: (_auth, botId) => (botId === "views" ? "Only an admin can delete a bot that is shared." : null),
    mayLayer: () => () => true,
    record: (_auth, row) => { recorded.push(row); },
    freeTmp: async () => { asked.push({ kind: "tmp", botIds: [], before: 0 }); return { freedBytes: 7, leftBytes: 1 }; },
    everything: {
      preview: async ({ botId, before }) => { asked.push({ kind: "bot", botIds: [botId], before }); return { threads: 1, running: 0, bytes: 9, before }; },
      clear: async ({ botId, before }) => { asked.push({ kind: "clear bot", botIds: [botId], before }); return before === 1 ? { refused: "It is working." } : { cleared: 1, running: 0, filesLeft: 0, pending: 0, freedBytes: 9, memory: "cleared" }; },
    },
    history: {
      previewCleanup: async (days) => { asked.push({ kind: "cleanup", botIds: [], before: days }); return { threads: 3, running: 0, bytes: 5, before: 1 }; },
      preview: async ({ botIds, before }) => { asked.push({ kind: "preview", botIds, before }); return { threads: 1, running: 0, bytes: 5, before }; },
      clear: async ({ botIds, before }) => { asked.push({ kind: "clear", botIds, before }); return before === 1 ? null : { cleared: 1, running: 0, filesLeft: 0, pending: 0, freedBytes: 5 }; },
    },
    measure: async (bots) => {
      measured.push(bots.map((bot) => bot.id));
      return { bots: bots.map((bot) => ({ botId: bot.id, name: bot.name, botFolderBytes: 1, threadFilesBytes: 2, engineSessionsBytes: 3, totalBytes: 6 })), updaterBytes: 4, tmpBytes: 5, measuredAt: 9 } satisfies StorageReport;
    },
  });
  const call = async (path: string, auth: RequestAuth = OWNER, method = "GET", sentBody: unknown = {}) => {
    const sent: { status?: number; body?: any } = {};
    const out = await route({
      req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL(path, "http://127.0.0.1"), path: path.split("?")[0]!, method, auth,
      readBody: (async () => sentBody) as RouteContext["readBody"],
      json: ((_res: ServerResponse, status: number, body: unknown) => { sent.status = status; sent.body = body; }) as RouteContext["json"],
    });
    return { out, ...sent };
  };
  return { call, measured, asked, recorded };
}

describe("storage routes", () => {
  it("answers the owner with every bot", async () => {
    const { call, measured } = setup();
    const answer = await call("/api/storage");
    expect(answer.status).toBe(200);
    expect(answer.body.bots.map((bot: { botId: string }) => bot.botId)).toEqual(["mine", "edits", "views", "hidden"]);
    expect(measured).toEqual([["mine", "edits", "views", "hidden"]]);
  });

  it("refuses the whole report to anyone but the owner or an admin", async () => {
    const { call, measured } = setup();
    expect((await call("/api/storage", MEMBER)).status).toBe(403);
    expect((await call("/api/storage", SERVICE)).status).toBe(403);
    expect(measured).toEqual([]);
  });

  it("shows one bot only to someone who sees it and may manage it", async () => {
    const { call, measured } = setup();
    const edits = await call("/api/bots/edits/storage", MEMBER);
    expect(edits.status).toBe(200);
    expect(edits.body).toEqual({ bot: { botId: "edits", name: "EDITS", botFolderBytes: 1, threadFilesBytes: 2, engineSessionsBytes: 3, totalBytes: 6 } });
    expect((await call("/api/bots/views/storage", MEMBER)).status).toBe(403);
    expect((await call("/api/bots/hidden/storage", MEMBER)).status).toBe(404);
    expect((await call("/api/bots/nobody/storage", OWNER)).status).toBe(404);
    expect(measured).toEqual([["edits"]]);
  });

  it("only reads", async () => {
    const { call } = setup();
    expect((await call("/api/storage", OWNER, "DELETE")).status).toBe(405);
    expect((await call("/api/bots/mine/storage", OWNER, "POST")).status).toBe(405);
  });

  it("measures once for requests that arrive together", async () => {
    const { call, measured } = setup();
    await Promise.all([call("/api/storage"), call("/api/storage")]);
    expect(measured).toHaveLength(1);
  });

  it("leaves other paths alone", async () => {
    const { call } = setup();
    expect((await call("/api/storage/x")).out).toBe(PASS);
    expect((await call("/api/bots/mine")).out).toBe(PASS);
  });

  it("keeps both routes behind the admin scope, so a member's chat-only session never reaches them", () => {
    expect(requiredScope("GET", "/api/storage")).toBe("admin");
    expect(requiredScope("GET", "/api/bots/mine/storage")).toBe("admin");
  });
});

describe("clear history routes", () => {
  const clear = "/api/storage/history/clear";

  it("previews one bot or all, at each age, and hands the cutoff to the clear", async () => {
    const { call, asked } = setup();
    expect((await call("/api/storage/history?bot=mine&days=30")).body).toEqual({ threads: 1, running: 0, bytes: 5, before: NOW - 30 * DAY });
    expect((await call("/api/storage/history")).body.before).toBe(NOW);
    expect((await call(clear, OWNER, "POST", { bot: "mine", before: NOW - 30 * DAY })).body).toEqual({ cleared: 1, running: 0, filesLeft: 0, pending: 0, freedBytes: 5 });
    expect(asked).toEqual([
      { kind: "preview", botIds: ["mine"], before: NOW - 30 * DAY },
      { kind: "preview", botIds: ["mine", "edits", "views", "hidden"], before: NOW },
      { kind: "clear", botIds: ["mine"], before: NOW - 30 * DAY },
    ]);
  });

  it("refuses another age, a clear without its bot or cutoff, and a cutoff in the future", async () => {
    const { call, asked } = setup();
    for (const days of ["0", "1", "-7", "abc", ""]) expect((await call(`/api/storage/history?days=${days}`)).status).toBe(400);
    for (const body of [null, {}, { bot: "mine" }, { before: NOW }, { bot: 1, before: NOW }, { bot: null, before: "1" }, { bot: null, before: NOW + 1 }, { bot: null, before: 0 }, { bot: null, before: 1.5 }]) {
      expect((await call(clear, OWNER, "POST", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call(clear)).status).toBe(405);
    expect((await call("/api/storage/history", OWNER, "POST")).status).toBe(405);
    expect(asked).toEqual([]);
  });

  it("lets a member clear only a bot they manage, and a bot's own process nothing", async () => {
    const { call, asked } = setup();
    const before = NOW;
    expect((await call(clear, MEMBER, "POST", { bot: null, before })).status).toBe(403);
    expect((await call(clear, MEMBER, "POST", { bot: "views", before })).status).toBe(403);
    expect((await call(clear, MEMBER, "POST", { bot: "hidden", before })).status).toBe(404);
    expect((await call(clear, OWNER, "POST", { bot: "gone", before })).status).toBe(404);
    for (const bot of [null, "edits", "mine"]) expect((await call(clear, SERVICE, "POST", { bot, before })).status).toBe(403);
    expect((await call("/api/storage/history?bot=edits", SERVICE)).status).toBe(403);
    expect((await call("/api/storage/history", MEMBER)).status).toBe(403);
    expect(asked).toEqual([]);
    expect((await call(clear, MEMBER, "POST", { bot: "edits", before })).status).toBe(200);
  });

  it("says so while another clear runs", async () => {
    expect((await setup().call(clear, OWNER, "POST", { bot: null, before: 1 })).status).toBe(409);
  });
});

describe("clear everything routes", () => {
  const clear = "/api/storage/bot/clear";

  it("previews and clears one bot once its name is typed, and records who did it", async () => {
    const { call, asked, recorded } = setup();
    expect((await call("/api/storage/bot?bot=mine")).body).toEqual({ threads: 1, running: 0, bytes: 9, before: NOW });
    expect((await call(clear, OWNER, "POST", { bot: "mine", before: NOW, name: " MINE " })).body).toMatchObject({ memory: "cleared" });
    expect(asked.map((one) => one.kind)).toEqual(["bot", "clear bot"]);
    expect(recorded).toEqual([{ category: "bot", action: "bot.clear", target: { kind: "bot", id: "mine", name: "MINE" }, changed: ["conversations", "memory", "skills"] }]);
    expect(requiredScope("POST", clear)).toBe("admin");
  });

  it("refuses without the bot, its cutoff or its exact name, and passes on why it cannot go now", async () => {
    const { call, asked, recorded } = setup();
    for (const body of [null, {}, { bot: null, before: NOW, name: "MINE" }, { bot: "mine", name: "MINE" }, { bot: "mine", before: NOW + 1, name: "MINE" }, { bot: "mine", before: NOW }, { bot: "mine", before: NOW, name: "mine" }, { bot: "mine", before: NOW, name: "EDITS" }]) {
      expect((await call(clear, OWNER, "POST", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call(clear)).status).toBe(405);
    expect((await call("/api/storage/bot?bot=mine", OWNER, "POST")).status).toBe(405);
    expect(asked).toEqual([]);
    expect(await call(clear, OWNER, "POST", { bot: "mine", before: 1, name: "MINE" })).toMatchObject({ status: 409, body: { error: "It is working." } });
    expect(recorded).toEqual([]);
  });

  it("is for people who manage the bot and may delete it, never a bot's own process", async () => {
    const { call, asked } = setup();
    const body = (bot: string) => ({ bot, before: NOW, name: bot.toUpperCase() });
    for (const [auth, bot, status] of [[SERVICE, "mine", 403], [SERVICE, "edits", 403], [MEMBER, "mine", 403], [MEMBER, "hidden", 404], [OWNER, "gone", 404], [OWNER, "views", 403]] as const) {
      expect((await call(clear, auth, "POST", body(bot))).status, bot).toBe(status);
      expect((await call(`/api/storage/bot?bot=${bot}`, auth)).status, bot).toBe(status);
    }
    expect((await call("/api/storage/bot")).status).toBe(404);
    expect(asked).toEqual([]);
  });

  it("previews the automatic cleanup only at an age it offers, for the owner or an admin", async () => {
    const { call, asked } = setup();
    expect((await call("/api/storage/cleanup?days=90")).body).toMatchObject({ threads: 3 });
    for (const days of ["", "1", "7", "x"]) expect((await call(`/api/storage/cleanup?days=${days}`)).status).toBe(400);
    for (const auth of [MEMBER, SERVICE]) expect((await call("/api/storage/cleanup?days=90", auth)).status).toBe(403);
    expect((await call("/api/storage/cleanup?days=90", OWNER, "POST")).status).toBe(405);
    expect(asked).toEqual([{ kind: "cleanup", botIds: [], before: 90 }]);
  });
});

describe("freeing up temporary files", () => {
  const path = "/api/storage/tmp/clear";

  it("is for the owner or an admin only, and says what went", async () => {
    const { call, asked } = setup();
    expect(requiredScope("POST", path)).toBe("admin");
    for (const auth of [MEMBER, SERVICE]) expect((await call(path, auth, "POST")).status).toBe(403);
    expect((await call(path, OWNER, "GET")).status).toBe(405);
    expect(asked).toEqual([]);
    const { status, body } = await call(path, OWNER, "POST");
    expect([status, body]).toEqual([200, { freedBytes: 7, leftBytes: 1 }]);
  });
});

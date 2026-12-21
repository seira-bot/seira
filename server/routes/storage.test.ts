import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";

import type { StorageReport } from "../../shared/storage-report.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import type { StorageBot } from "../storage-report.ts";
import { createStorageRoutes } from "./storage.ts";
import { PASS, type RouteContext } from "./table.ts";

const BOTS: StorageBot[] = ["mine", "edits", "views", "hidden"].map((id) => ({ id, name: id.toUpperCase(), threadIds: [], sessions: [] }));
const OWNER = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
const SERVICE = { kind: "loopback", scopes: ["client"], trust: "service" } as RequestAuth;
const MEMBER = { kind: "session", scopes: ["client"], session: { id: "s" } } as unknown as RequestAuth;

function setup() {
  const measured: string[][] = [];
  const route = createStorageRoutes({
    bots: () => BOTS,
    sees: (auth, botId) => auth === OWNER || botId !== "hidden",
    mayManage: (auth, botId) => auth === OWNER || botId === "edits",
    measure: async (bots) => {
      measured.push(bots.map((bot) => bot.id));
      return { bots: bots.map((bot) => ({ botId: bot.id, name: bot.name, botFolderBytes: 1, threadFilesBytes: 2, engineSessionsBytes: 3, totalBytes: 6 })), updaterBytes: 4, tmpBytes: 5, measuredAt: 9 } satisfies StorageReport;
    },
  });
  const call = async (path: string, auth: RequestAuth = OWNER, method = "GET") => {
    const sent: { status?: number; body?: any } = {};
    const out = await route({
      req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL(path, "http://127.0.0.1"), path, method, auth,
      readBody: (async () => ({})) as RouteContext["readBody"],
      json: ((_res: ServerResponse, status: number, body: unknown) => { sent.status = status; sent.body = body; }) as RouteContext["json"],
    });
    return { out, ...sent };
  };
  return { call, measured };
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

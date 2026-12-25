import { rmSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { createBotHolds } from "../host/bot-holds.ts";
import { closeMessageDb } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import { SessionRegistry } from "../sessions.ts";
import { Store, type BotRecord } from "../store.ts";
import { createDepartmentPauseRoutes } from "./department-pause.ts";
import { PASS } from "./table.ts";

const PATH = "/api/sidebar-sections/paused";
const phone: RequestAuth = { kind: "loopback", scopes: ["admin", "client"], companionDevice: "phone" };
const desktop: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const missing = { status: 404, body: { error: "No such department", errorKey: "serverError.department.notFound", errorCode: "SEI-BOT-101" } };
const ended = { status: 401, body: { error: "unauthorized: this session has expired or was revoked" } };

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

function fixture() {
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const scout = store.createBot({ name: "Scout", section: "Sales" });
  const rook = store.createBot({ name: "Rook", section: "Sales" });
  const other = store.createBot({ name: "Other", section: "Support" });
  const sessions = new SessionRegistry({ file: join(DATA_DIR, "sessions.json") });
  const holds = createBotHolds({ dataDir: DATA_DIR, bots: () => store.bots, line: (_language, key) => key, changed: () => {} });
  const unseen = new Set<string>();
  const stop = vi.fn(async (ids: readonly string[]) => ({ stopped: ids.length, mayStillRun: 0 }));
  const audit = vi.fn();
  const handler = createDepartmentPauseRoutes({
    store, sessions, holds, stop, audit,
    visibleFor: () => ({ bot: (id: string) => !unseen.has(id), group: (id: string) => !unseen.has(id), sections: (names: readonly string[]) => names.filter((name) => !unseen.has(name)) }),
  });
  const call = async (method: string, body?: unknown, options: { auth?: RequestAuth; path?: string; duringRead?: (req: IncomingMessage) => void; headers?: IncomingMessage["headers"] } = {}) => {
    const { auth = phone, path = PATH, duringRead, headers = {} } = options;
    const req = new IncomingMessage(new Socket());
    req.headers = headers;
    const sent: Array<{ status: number; body: any }> = [];
    const result = await handler({
      req, res: {} as ServerResponse, url: new URL(path, "http://localhost"), path, method, auth,
      json: (_res, status, value) => { sent.push({ status, body: value }); },
      readBody: async () => { duringRead?.(req); return body; },
    });
    if (result === PASS) return { status: 0, body: PASS };
    expect(sent).toHaveLength(1);
    return sent[0]!;
  };
  const pairedAdmin = () => {
    const { code } = sessions.openPairing({ device: "phone", scopes: ["admin", "client"] });
    const pair = sessions.exchange({ code, label: "Phone", source: "local" });
    if (!pair.ok) throw new Error(pair.error);
    const session = sessions.authenticate(pair.token)!;
    expect(session.pairedDevice).toBe(true);
    return { session, auth: { kind: "session", session, scopes: session.scopes, via: "bearer" } as RequestAuth };
  };
  return { store, scout, rook, other, sessions, holds, unseen, stop, audit, call, pairedAdmin };
}

describe("a paired phone pauses one department", () => {
  it("pauses it, stops its bots, records it, and resumes without stopping anything", async () => {
    const { scout, rook, holds, stop, audit, call } = fixture();
    expect(await call("POST", { name: " Sales ", paused: true })).toEqual({ status: 200, body: { departments: ["Sales"], bots: [], heldBots: [rook.id, scout.id], all: false, stopped: 2, mayStillRun: 0 } });
    expect(stop.mock.calls).toEqual([[[rook.id, scout.id]]]);
    expect(await call("GET")).toEqual({ status: 200, body: { departments: ["Sales"], bots: [], heldBots: [rook.id, scout.id], all: false } });
    expect(await call("POST", { name: "Sales", paused: false })).toEqual({ status: 200, body: { departments: [], bots: [], heldBots: [], all: false, stopped: 0, mayStillRun: 0 } });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(holds.state()).toEqual({ bots: [], departments: [] });
    expect(audit.mock.calls.map(([entry, auth]) => [entry, auth])).toEqual([
      [{ kind: "department", id: "Sales", name: "Sales", paused: true }, phone],
      [{ kind: "department", id: "Sales", name: "Sales", paused: false }, phone],
    ]);
  });

  it("says what stays paused after a resume: a bot by itself, or every bot", async () => {
    const { scout, rook, other, holds, call } = fixture();
    holds.set("bot", rook.id, true);
    await call("POST", { name: "Sales", paused: true });
    expect((await call("POST", { name: "Sales", paused: false })).body).toMatchObject({ departments: [], bots: [rook.id], heldBots: [rook.id], all: false });
    holds.set("all", "", true);
    expect((await call("GET")).body).toEqual({ departments: [], bots: [rook.id], heldBots: [other.id, rook.id, scout.id], all: true });
  });

  it("reports the bots whose work may still run", async () => {
    const { stop, holds, call } = fixture();
    stop.mockResolvedValueOnce({ stopped: 1, mayStillRun: 1 });
    expect((await call("POST", { name: "Sales", paused: true })).body).toMatchObject({ departments: ["Sales"], stopped: 1, mayStillRun: 1 });
    expect(holds.state().departments).toEqual(["Sales"]);
  });

  it("accepts nothing but one department and whether it is paused", async () => {
    const { scout, holds, call } = fixture();
    for (const body of [null, {}, { name: "Sales" }, { name: "  ", paused: true }, { name: "Sales", paused: "yes" }, { kind: "all", paused: true }, { kind: "bot", id: scout.id, paused: true }, { name: "Sales", paused: true, kind: "all" }, { name: "x".repeat(201), paused: true }]) {
      expect((await call("POST", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(holds.state()).toEqual({ bots: [], departments: [] });
    for (const method of ["PUT", "PATCH", "DELETE"]) expect((await call(method)).body).toBe(PASS);
    expect((await call("GET", undefined, { path: "/api/sidebar-sections" })).body).toBe(PASS);
  });

  it("follows a renamed department and does not know its old name", async () => {
    const { store, scout, rook, holds, call } = fixture();
    await call("POST", { name: "Sales", paused: true });
    expect(store.renameSection("Sales", "Revenue")).toBeUndefined();
    holds.rename("Sales", "Revenue");
    expect((await call("GET")).body).toMatchObject({ departments: ["Revenue"], heldBots: [rook.id, scout.id] });
    expect(await call("POST", { name: "Sales", paused: false })).toEqual(missing);
    expect((await call("POST", { name: "Revenue", paused: false })).body).toMatchObject({ departments: [], heldBots: [] });
  });
});

describe("a department that the phone does not see whole", () => {
  const cases = {
    "a bot out of view": ({ rook, unseen }) => { unseen.add(rook.id); },
    "an archived bot": ({ store, rook }) => { store.patchBot(rook.id, { hidden: true }); },
    "a bot that moved away": ({ store, rook }) => { store.patchBot(rook.id, { movedTo: { team: { id: "my-cloud", name: "My Cloud" }, state: "moved", at: 1 } } as Partial<BotRecord>); },
    "a manager out of view": ({ store, unseen }) => {
      const manager = store.createBot({ section: "Office" });
      store.setChiefOfStaff(manager.id);
      store.patchBot(manager.id, { managedSections: [" Sales "] });
      unseen.add(manager.id);
    },
    "a group out of view": ({ store, scout, unseen }) => { unseen.add(store.createGroup("Room", [scout.id], false, "Sales").id); },
    "the department itself out of view": ({ unseen }) => { unseen.add("Sales"); },
  } satisfies Record<string, (setup: ReturnType<typeof fixture>) => void>;

  it.each(Object.entries(cases))("with %s, is refused like an unknown one and left out of the state", async (name, hide) => {
    const setup = fixture();
    const { rook, holds, stop, audit, call } = setup;
    hide(setup);
    for (const paused of [true, false]) {
      expect(await call("POST", { name: "Sales", paused })).toEqual(missing);
      expect(await call("POST", { name: "Nowhere", paused })).toEqual(missing);
    }
    expect(holds.state()).toEqual({ bots: [], departments: [] });
    expect(stop).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();

    holds.set("department", "Sales", true);
    holds.set("bot", rook.id, true);
    const { body } = await call("GET");
    expect(body.departments).toEqual([]);
    expect(Object.keys(body).sort()).toEqual(["all", "bots", "departments", "heldBots"]);
    if (["a bot out of view", "an archived bot", "a bot that moved away"].includes(name)) expect(JSON.stringify(body)).not.toContain(rook.id);
  });

  it("applies to a phone paired with the server directly, and to a standalone companion", async () => {
    const setup = fixture();
    setup.unseen.add(setup.rook.id);
    const { auth } = setup.pairedAdmin();
    expect(await setup.call("POST", { name: "Sales", paused: true }, { auth })).toEqual(missing);
    expect(await setup.call("POST", { name: "Sales", paused: true }, { auth: desktop, headers: { "x-seira-companion": "1", "x-seira-companion-device": "phone" } })).toEqual(missing);
    expect(setup.holds.state().departments).toEqual([]);
  });

  it("does not hold back the desktop, whose answer still names no bot it does not see", async () => {
    const { rook, scout, holds, unseen, call } = fixture();
    unseen.add(rook.id);
    expect(await call("POST", { name: "Sales", paused: true }, { auth: desktop })).toMatchObject({ status: 200, body: { departments: ["Sales"], heldBots: [scout.id] } });
    expect(holds.heldBots()).toContain(rook.id);
    expect(await call("POST", { name: "Nowhere", paused: true }, { auth: desktop })).toEqual(missing);
  });
});

describe("access that ends during the request", () => {
  it("pauses nothing when the session ends while the body arrives", async () => {
    const { sessions, holds, stop, audit, call, pairedAdmin } = fixture();
    const { session, auth } = pairedAdmin();
    expect(await call("POST", { name: "Sales", paused: true }, { auth, duringRead: () => { expect(sessions.revoke(session.id)).toBe(true); } })).toEqual(ended);
    expect(holds.state().departments).toEqual([]);
    expect(stop).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it.each([
    ["verified", phone, {}],
    ["standalone", desktop, { "x-seira-companion": "1", "x-seira-companion-device": "phone" }],
  ] as const)("pauses nothing when the %s companion closes the connection of a revoked device", async (_kind, auth, headers) => {
    const { holds, stop, call } = fixture();
    expect(await call("POST", { name: "Sales", paused: true }, { auth, headers, duringRead: (req) => { req.socket.destroy(); } })).toEqual(ended);
    expect(holds.state().departments).toEqual([]);
    expect(stop).not.toHaveBeenCalled();
    expect((await call("POST", { name: "Sales", paused: true }, { auth, headers })).status).toBe(200);
  });

  it("keeps the pause but tells a session that ended while work stopped nothing", async () => {
    const { sessions, holds, stop, audit, call, pairedAdmin } = fixture();
    const { session, auth } = pairedAdmin();
    stop.mockImplementationOnce(async () => { sessions.revoke(session.id); return { stopped: 2, mayStillRun: 0 }; });
    expect(await call("POST", { name: "Sales", paused: true }, { auth })).toEqual(ended);
    expect(holds.state().departments).toEqual(["Sales"]);
    expect(audit).toHaveBeenCalledTimes(1);
  });
});

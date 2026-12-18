import { rmSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { DepartmentFolders } from "../department-folders.ts";
import { closeMessageDb } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import { SessionRegistry } from "../sessions.ts";
import { Store, sectionKey, type BotRecord } from "../store.ts";
import type { FolderAccess } from "../folder-access.ts";
import { createBotFolders } from "../bot-folders.ts";
import { createSidebarSectionRoutes, storeRefusal } from "./sidebar-sections.ts";
import type { RouteContext } from "./table.ts";

const allVisible = () => ({ bot: () => true, group: () => true, sections: (names: readonly string[]) => [...names] });

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

describe("a department refusal the store words", () => {
  it("carries its key, with the store's English unchanged", () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    store.createBot({ name: "Scout", section: "Delivery" });
    const missing = store.deleteSection("Nowhere")!;
    expect(storeRefusal(store.renameSection("Nowhere", "Elsewhere")!)).toEqual(storeRefusal(missing));
    const badName = store.renameSection("Delivery", "Bad\u0001name")!;
    expect(storeRefusal(missing)).toEqual({ error: "No such department", errorKey: "serverError.department.notFound", errorCode: "SEI-BOT-101" });
    expect(storeRefusal(badName)).toEqual({
      error: "Department name must be 1 to 60 characters without control characters", errorKey: "serverError.department.nameRule", errorCode: "SEI-BOT-104",
    });
  });

  it("stays plain English when the app has no words for it", () => {
    expect(storeRefusal("A team with that name already exists")).toEqual({ error: "A team with that name already exists" });
  });
});

describe("a paired device filing bots", () => {
  const bots = new Map<string, BotRecord>([
    ["auto", { id: "auto", section: "Home" } as BotRecord],
    ["pinned", { id: "pinned", section: "Home", computer: "local" } as BotRecord],
  ]);
  const filed: Array<[string[], string]> = [];
  const store = {
    sections: ["Home", "Studio"],
    bot: (id: string) => bots.get(id),
    setBotsSection: (ids: string[], name: string) => {
      filed.push([ids, name]);
      return { ok: true, bots: ids.map((id) => bots.get(id)!) };
    },
  } as unknown as Store;
  const handler = createSidebarSectionRoutes({
    store, maxBots: 100, assertComputerChangeIdle: () => {}, wireBot: (bot) => bot as never, folderAccessChanges: () => false,
    sessions: { isLive: () => true }, visibleFor: allVisible, renameChangesFolders: () => false,
  });
  const post = async (auth: RequestAuth, body: unknown) => {
    const sent: Array<{ status: number; body: any }> = [];
    await handler({
      req: { headers: {} } as IncomingMessage,
      res: {} as ServerResponse,
      url: new URL("http://localhost/api/sidebar-sections"),
      path: "/api/sidebar-sections",
      method: "POST",
      auth,
      json: ((_res: ServerResponse, status: number, response: unknown) => {
        sent.push({ status, body: response });
      }) as RouteContext["json"],
      readBody: (async () => body) as RouteContext["readBody"],
    });
    return sent[0]!;
  };
  const phone = { kind: "loopback", scopes: ["admin", "client"], companionDevice: "d1" } as RequestAuth;

  beforeEach(() => {
    filed.length = 0;
  });

  it("files an Auto bot and a bot with its own computer into a department", async () => {
    expect((await post(phone, { name: "Studio", botIds: ["auto"] })).status).toBe(200);
    expect((await post(phone, { name: "Studio", botIds: ["pinned"] })).status).toBe(200);
    expect(filed).toEqual([[["auto"], "Studio"], [["pinned"], "Studio"]]);
  });
});

describe("a paired device moving a bot whose folder access would change", () => {
  const SHARED = "/srv/shared";
  const departments = new Map<string, FolderAccess>([
    ["Locked", { limited: true, folders: [] }],
    ["Writers", { limited: false, folders: [{ path: SHARED, write: true }] }],
  ]);
  const bots = new Map<string, BotRecord>();
  const store = {
    get sections() { return ["Locked", "Writers", "Plain", "Other"]; },
    get bots() { return [...bots.values()]; },
    deleteSection: (name: string) => {
      for (const bot of bots.values()) if (sectionKey(bot.section) === name) bot.section = undefined;
      return null;
    },
    bot: (id: string) => bots.get(id),
    setBotsSection: (ids: string[], name: string) => {
      for (const id of ids) bots.get(id)!.section = name || undefined;
      return { ok: true, bots: ids.map((id) => bots.get(id)!) };
    },
    updateTeamMembers: (section: string, add: string[], remove: string[]) => {
      for (const id of add) bots.get(id)!.section = section;
      for (const id of remove) bots.get(id)!.section = undefined;
      return { ok: true, bots: [...add, ...remove].map((id) => bots.get(id)!) };
    },
  } as unknown as Store;
  const folders = createBotFolders({ bot: (id) => bots.get(id), departments: { get: (name) => departments.get(name) }, dataDir: "/nonexistent-data" });
  const handler = createSidebarSectionRoutes({
    store, maxBots: 100, assertComputerChangeIdle: () => {}, wireBot: (bot) => bot as never, folderAccessChanges: folders.changesOnMove,
    sessions: { isLive: () => true }, visibleFor: allVisible, renameChangesFolders: () => false,
  });
  const call = async (auth: RequestAuth, method: string, body: unknown, section?: string) => {
    const sent: Array<{ status: number; body: any }> = [];
    const url = new URL("http://localhost/api/sidebar-sections");
    if (section) url.searchParams.set("section", section);
    await handler({
      req: { headers: {} } as IncomingMessage, res: {} as ServerResponse, url, path: "/api/sidebar-sections", method, auth,
      json: ((_res: ServerResponse, status: number, response: unknown) => { sent.push({ status, body: response }); }) as RouteContext["json"],
      readBody: (async () => body) as RouteContext["readBody"],
    });
    return sent[0]!;
  };
  const phone = { kind: "loopback", scopes: ["admin", "client"], companionDevice: "d1" } as RequestAuth;
  const owner = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;

  beforeEach(() => {
    bots.clear();
    bots.set("limited", { id: "limited", section: "Locked" } as BotRecord);
    bots.set("free", { id: "free", section: "Plain" } as BotRecord);
  });

  it("refuses to move a bot out of a limited department and keeps its section", async () => {
    const answer = await call(phone, "POST", { name: "Plain", botIds: ["limited"] });
    expect(answer.status).toBe(403);
    expect(answer.body.errorKey).toBe("serverError.department.moveChangesFolders");
    expect(bots.get("limited")!.section).toBe("Locked");
    expect((await call(phone, "POST", { name: "", botIds: ["limited"] })).status).toBe(403);
    expect(bots.get("limited")!.section).toBe("Locked");
  });

  it("refuses to move a bot into a department with a write grant", async () => {
    expect((await call(phone, "POST", { name: "Writers", botIds: ["free"] })).status).toBe(403);
    expect(bots.get("free")!.section).toBe("Plain");
  });

  it("allows a move between departments without folder settings", async () => {
    expect((await call(phone, "POST", { name: "Other", botIds: ["free"] })).status).toBe(200);
    expect(bots.get("free")!.section).toBe("Other");
  });

  it("lets the owner move the limited bot", async () => {
    expect((await call(owner, "POST", { name: "Plain", botIds: ["limited"] })).status).toBe(200);
    expect(bots.get("limited")!.section).toBe("Plain");
  });

  it("applies the same rule to a department update", async () => {
    expect((await call(phone, "PUT", { addBotIds: ["free"], removeBotIds: [] }, "Writers")).status).toBe(403);
    expect((await call(phone, "PUT", { addBotIds: [], removeBotIds: ["limited"] }, "Locked")).status).toBe(403);
    expect(bots.get("free")!.section).toBe("Plain");
    expect(bots.get("limited")!.section).toBe("Locked");
    expect((await call(phone, "PUT", { addBotIds: ["free"], removeBotIds: [] }, "Other")).status).toBe(200);
    expect((await call(owner, "PUT", { addBotIds: ["free"], removeBotIds: [] }, "Writers")).status).toBe(200);
  });

  it("refuses to delete a department with folder settings and members", async () => {
    const answer = await call(phone, "DELETE", undefined, "Locked");
    expect(answer.status).toBe(403);
    expect(answer.body.errorKey).toBe("serverError.department.moveChangesFolders");
    expect(bots.get("limited")!.section).toBe("Locked");
  });

  it("counts a member whose saved department name has spaces around it", async () => {
    bots.set("spaced", { id: "spaced", section: " Locked " } as BotRecord);
    bots.delete("limited");
    expect((await call(phone, "DELETE", undefined, "Locked")).status).toBe(403);
    expect(bots.get("spaced")!.section).toBe(" Locked ");
  });

  it("deletes a plain department from a paired device", async () => {
    expect((await call(phone, "DELETE", undefined, "Plain")).status).toBe(200);
    expect(bots.get("free")!.section).toBeUndefined();
  });

  it("lets the owner delete a department with folder settings", async () => {
    expect((await call(owner, "DELETE", undefined, "Locked")).status).toBe(200);
    expect(bots.get("limited")!.section).toBeUndefined();
  });
});

describe("a paired administrator renames a department", () => {
  const phone: RequestAuth = { kind: "loopback", scopes: ["admin", "client"], companionDevice: "phone" };
  const desktop: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

  const fixture = () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = store.createBot({ name: "Scout", section: "Sales" });
    const folders = new DepartmentFolders(join(DATA_DIR, "department-folders.json"));
    const unseen = new Set<string>();
    const sessions = new SessionRegistry({ file: join(DATA_DIR, "sessions.json") });
    const visibleFor = vi.fn(() => ({ ...allVisible(), bot: (id: string) => !unseen.has(id), group: (id: string) => !unseen.has(id) }));
    const renameChangesFolders = vi.fn((from: string, to: string) => folders.renameRisksAccess(from, to));
    const renamed = vi.fn((from: string, to: string | null) => { if (to) folders.rename(from, to); });
    const handler = createSidebarSectionRoutes({
      store, sessions, maxBots: 100, assertComputerChangeIdle: () => {}, wireBot: (entry) => entry as never,
      visibleFor, folderAccessChanges: () => false, renameChangesFolders, renamed,
    });
    const rename = async (name: string, auth: RequestAuth = phone, duringRead?: (req: IncomingMessage) => void, headers: IncomingMessage["headers"] = {}) => {
      const req = new IncomingMessage(new Socket());
      req.headers = headers;
      const url = new URL("http://localhost/api/sidebar-sections?section=Sales");
      const sent: Array<{ status: number; body: unknown }> = [];
      await handler({
        req, res: {} as ServerResponse, url, path: url.pathname, method: "PATCH", auth,
        json: (_res, status, body) => { sent.push({ status, body }); },
        readBody: async () => { duringRead?.(req); return { name }; },
      });
      return sent[0]!;
    };
    return { store, bot, folders, unseen, rename, sessions, visibleFor, renameChangesFolders, renamed };
  };

  it("lets a paired phone rename a department without folder settings", async () => {
    const { bot, rename, renamed } = fixture();
    expect((await rename(" Revenue ")).status).toBe(200);
    expect(bot.section).toBe("Revenue");
    expect(renamed).toHaveBeenCalledWith("Sales", "Revenue");
  });

  it.each(["verified", "standalone"])("refuses a rename when the %s companion closes the socket during the body read", async (kind) => {
    const { store, bot, rename, visibleFor, renameChangesFolders, renamed } = fixture();
    const auth = kind === "verified" ? phone : desktop;
    const headers = kind === "verified" ? {} : { "x-seira-companion": "1", "x-seira-companion-device": "phone" };
    const before = store.sections;
    const changed = vi.fn();
    store.onChange(changed);
    const answer = await rename("Revenue", auth, (req) => { req.socket.destroy(); }, headers);
    expect(answer.status).toBe(401);
    expect(store.sections).toEqual(before);
    expect(bot.section).toBe("Sales");
    expect(visibleFor).not.toHaveBeenCalled();
    expect(renameChangesFolders).not.toHaveBeenCalled();
    expect(renamed).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect((await rename("Revenue", auth, undefined, headers)).status).toBe(200);
    expect(bot.section).toBe("Revenue");
    expect(renamed).toHaveBeenCalledExactlyOnceWith("Sales", "Revenue");
  });

  it("rejects a paired admin whose session ends while the request body arrives", async () => {
    const { store, bot, sessions, rename, visibleFor, renameChangesFolders, renamed } = fixture();
    const { code } = sessions.openPairing({ device: "phone", scopes: ["admin", "client"] });
    const pair = sessions.exchange({ code, label: "Phone", source: "local" });
    if (!pair.ok) throw new Error(pair.error);
    const session = sessions.authenticate(pair.token)!;
    expect(session.pairedDevice).toBe(true);
    expect(session.scopes).toContain("admin");
    const auth: RequestAuth = { kind: "session", session, scopes: session.scopes, via: "bearer" };
    const before = store.sections;
    const changed = vi.fn();
    store.onChange(changed);
    const answer = await rename("Revenue", auth, () => { expect(sessions.revoke(session.id)).toBe(true); });
    expect(answer).toEqual({ status: 401, body: { error: "unauthorized: this session has expired or was revoked" } });
    expect(store.sections).toEqual(before);
    expect(bot.section).toBe("Sales");
    expect(visibleFor).not.toHaveBeenCalled();
    expect(renameChangesFolders).not.toHaveBeenCalled();
    expect(renamed).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("refuses a phone rename before a failed folder write can leave the bot without its limits", async () => {
    const { store, bot, folders, rename, renamed } = fixture();
    const limits = { limited: true, folders: [] };
    folders.set("Sales", limits);
    const before = store.sections;
    const write = vi.spyOn(folders, "rename").mockImplementation(() => { throw new Error("disk full"); });
    expect(await rename("Revenue")).toMatchObject({ status: 403, body: { errorKey: "serverError.department.moveChangesFolders", errorCode: "SEI-BOT-126" } });
    expect(write).not.toHaveBeenCalled();
    expect(renamed).not.toHaveBeenCalled();
    expect(store.sections).toEqual(before);
    expect(bot.section).toBe("Sales");
    expect(folders.all()).toEqual({ Sales: limits });
  });

  it("keeps the department's folder limits when the desktop renames it", async () => {
    const { bot, folders, rename } = fixture();
    const limits = { limited: true, folders: [] };
    folders.set("Sales", limits);
    expect((await rename(" Revenue ", desktop)).status).toBe(200);
    expect(bot.section).toBe("Revenue");
    expect(folders.all()).toEqual({ Revenue: limits });
  });

  it("refuses a name that would restore an old folder grant", async () => {
    const { bot, folders, rename } = fixture();
    folders.set("Old", { limited: false, folders: [{ path: "/srv/shared", write: true }] });
    for (const name of ["Old", "__proto__", "constructor"]) {
      expect(await rename(name)).toMatchObject({ status: 403, body: { errorKey: "serverError.department.moveChangesFolders", errorCode: "SEI-BOT-126" } });
    }
    expect(bot.section).toBe("Sales");
  });

  it("keeps every bot in place when one member is out of view or archived", async () => {
    const { store, bot, unseen, rename } = fixture();
    const other = store.createBot({ name: "Other", section: "Sales" });
    unseen.add(other.id);
    const missing = { status: 404, body: { error: "No such department", errorKey: "serverError.department.notFound", errorCode: "SEI-BOT-101" } };
    expect(await rename("Revenue")).toEqual(missing);
    unseen.clear();
    store.patchBot(other.id, { hidden: true });
    expect(await rename("Revenue")).toEqual(missing);
    expect([bot.section, other.section]).toEqual(["Sales", "Sales"]);
    expect((await rename("Revenue", desktop)).status).toBe(200);
    expect([bot.section, other.section]).toEqual(["Revenue", "Revenue"]);
  });

  it("protects a manager outside the department and a room that the rename would change", async () => {
    const { store, bot, unseen, rename } = fixture();
    const manager = store.createBot({ section: "Office" });
    store.setChiefOfStaff(manager.id);
    store.patchBot(manager.id, { managedSections: [" Sales "] });
    const room = store.createGroup("Room", [bot.id], false, "Sales");
    for (const id of [manager.id, room.id]) {
      unseen.add(id);
      expect((await rename("Revenue")).status).toBe(404);
      unseen.clear();
    }
    expect(bot.section).toBe("Sales");
    expect(room.section).toBe("Sales");
    expect(manager.managedSections).toEqual([" Sales "]);
  });

  it("returns the desktop errors for invalid and duplicate names", async () => {
    const { store, bot, folders, rename } = fixture();
    store.setBotsSection([], "Taken");
    folders.set("Taken", { limited: true, folders: [] });
    for (const [name, status] of [["  ", 400], ["x".repeat(61), 400], ["Bad\nname", 409], ["Taken", 409]] as const) {
      const answer = await rename(name);
      expect(answer.status).toBe(status);
      expect(answer).toEqual(await rename(name, desktop));
    }
    expect(bot.section).toBe("Sales");
  });
});

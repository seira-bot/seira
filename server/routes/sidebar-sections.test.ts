import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import { closeMessageDb } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store, sectionKey, type BotRecord } from "../store.ts";
import type { FolderAccess } from "../folder-access.ts";
import { createBotFolders } from "../bot-folders.ts";
import { createSidebarSectionRoutes, storeRefusal } from "./sidebar-sections.ts";
import type { RouteContext } from "./table.ts";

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
    expect(storeRefusal(missing)).toEqual({ error: "No such department", errorKey: "serverError.department.notFound" });
    expect(storeRefusal(badName)).toEqual({
      error: "Department name must be 1 to 60 characters without control characters", errorKey: "serverError.department.nameRule",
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
    renameSection: (from: string, to: string) => {
      for (const bot of bots.values()) if (bot.section === from) bot.section = to;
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

  it("renames a department with folder settings from a paired device", async () => {
    expect((await call(phone, "PATCH", { name: "Renamed" }, "Locked")).status).toBe(200);
    expect(bots.get("limited")!.section).toBe("Renamed");
  });
});

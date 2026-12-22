import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { NO_SUCH_BOT } from "../../shared/bot-read.ts";
import type { WireBot } from "../../shared/wire.ts";
import { VisibleSet, type ResolvedGrant, type Viewer } from "../bot-visibility.ts";
import { DATA_DIR, type AppConfig } from "../config.ts";
import { effectiveFolderAccess } from "../folder-access.ts";
import type { ModelSelection } from "../contracts.ts";
import { privateUntilShared } from "../new-bot-sharing.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { Store, type BotRecord } from "../store.ts";
import type { UsageCapsConfig } from "../usage-caps-config.ts";
import { createBotDuplicateRoute, type BotDuplicateRouteDeps } from "./bot-duplicate.ts";
import { PASS, type RouteContext } from "./table.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const KEY = "copy-request-key-0001";
const OWNER: RequestAuth = { kind: "loopback", scopes: ["admin"] };
const session = (record: Record<string, unknown>, scopes: string[]) =>
  ({ kind: "session", via: "bearer", scopes, session: { id: "s1", label: "Phone", scopes, ...record } }) as unknown as RequestAuth;
const PHONE = session({ pairedDevice: true }, ["admin", "client"]);
const member = (email: string) => session({ membershipAuthority: "team", email, pairedDevice: true }, ["client"]);

beforeEach(() => { rmSync(DATA_DIR, { recursive: true, force: true }); });

function fixture(options: { team?: boolean; max?: number; live?: () => boolean; held?: string[]; grant?: ResolvedGrant; caps?: UsageCapsConfig; model?: BotDuplicateRouteDeps["checkedModelSelection"] } = {}) {
  const cfg = (options.caps ? { usageCaps: options.caps } : {}) as AppConfig;
  const open = () => {
    const store = new Store(() => sonnet);
    if (options.team) store.newBotSharing = privateUntilShared;
    return store;
  };
  let store = open();
  const saveUsageCaps = vi.fn((caps: UsageCapsConfig) => { cfg.usageCaps = caps; });
  const send = async (id: string, body: unknown = { retryKey: KEY }, auth: RequestAuth = PHONE, headers: Record<string, string> = {}) => {
    const handler = createBotDuplicateRoute({
      store, cfg, maxWorkspaceBots: options.max ?? 100, paused: () => false, hostedModels: null,
      checkedModelSelection: options.model ?? ((raw: unknown) => ({ ok: true, selection: raw as ModelSelection })),
      wireBot: (record: BotRecord) => record as unknown as WireBot,
      visibleTo: (who: RequestAuth) => {
        const team = who.kind === "session" && who.session.membershipAuthority === "team";
        const viewer: Viewer = team && !who.scopes.includes("admin") ? { kind: "member", email: who.session.email } : { kind: "all" };
        const audiences = options.team ? { of: () => undefined, person: null } : undefined;
        return new VisibleSet(store.bots as never, store.groups as never, viewer, undefined, audiences, options.grant);
      },
      team: options.team ? { name: "Team", people: { has: () => true } } : null,
      held: (id: string) => options.held?.includes(id) === true, sessionLive: options.live ?? (() => true), saveUsageCaps,
    } as unknown as BotDuplicateRouteDeps);
    const sent: Array<{ status: number; body: any }> = [];
    const path = `/api/bots/${id}/duplicate`;
    const out = await handler({
      req: { headers, aborted: false, socket: {} } as unknown as IncomingMessage, res: {} as ServerResponse, url: new URL(`http://localhost${path}`), path, method: "POST", auth,
      json: ((_res: ServerResponse, status: number, response: unknown) => { sent.push({ status, body: response }); }) as RouteContext["json"],
      readBody: (async () => body) as RouteContext["readBody"],
    });
    expect(out).not.toBe(PASS);
    expect(sent).toHaveLength(1);
    return sent[0]!;
  };
  const source = (fields: Partial<BotRecord> = {}, profile: Parameters<Store["createBot"]>[0] = {}) => {
    const bot = store.createBot({ name: "Scout", title: "Research", soul: "Find sources.", ...profile });
    store.patchBot(bot.id, fields);
    return bot;
  };
  const copyOf = async (bot: BotRecord, auth: RequestAuth = PHONE) => {
    const sent = await send(bot.id, undefined, auth);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    return store.bot(sent.body.bot.id)!;
  };
  return { cfg, send, source, copyOf, saveUsageCaps, get store() { return store; }, restart: () => { store = open(); } };
}

describe("duplicating a bot from a phone", () => {
  it("copies who the bot is under a new name, with its own conversation", async () => {
    const fx = fixture();
    const bot = fx.source({ section: "Lab", description: "Reads papers", voice: "nova" });
    const copy = await fx.copyOf(bot);
    expect(copy).toMatchObject({ name: "Scout copy", title: "Research", description: "Reads papers", soul: "Find sources.", section: "Lab", voice: "nova", modelSelection: sonnet });
    expect(copy.id).not.toBe(bot.id);
    expect(copy.threadId).not.toBe(bot.threadId);
    const second = await fx.send(bot.id, { retryKey: "copy-request-key-0002" });
    expect(second.body.bot.name).toBe("Scout copy 2");
  });

  it("keeps every limit of the source, in the write that first records the copy", async () => {
    const fx = fixture({ caps: { stops: "everything", server: { dailyUsd: 9 }, bots: {} } });
    const limits: Partial<BotRecord> = {
      visibility: "admins", toolScope: { deny: ["native:Bash"] }, toolsOff: ["email"], helperModel: false, memoryEnabled: false, voiceNotes: false,
      browser: false, keepsOwnLevel: true, approvalMode: "ask", computer: "off", composio: false, connectorTools: {}, mcpServers: [],
      connectorScopes: { apps: { gmail: "read" } }, outbound: { policy: "ask" }, startsTodos: "manual", browserProfile: "guest",
    };
    const bot = fx.source({ ...limits, folderAccess: { limited: true, folders: [{ path: "/work", write: true }] } });
    fx.cfg.usageCaps!.bots![bot.id] = { dailyUsd: 2 };
    const shown: BotRecord[] = [];
    fx.store.onChange((change) => { if (change.type === "bot") shown.push(structuredClone(fx.store.bot(change.botId)!)); });
    const copy = await fx.copyOf(bot);
    const kept = { ...limits, connectorTools: fx.store.bot(bot.id)!.connectorTools, folderAccess: { limited: true, folders: [] } };
    expect(copy).toMatchObject(kept);
    expect(shown[0]).toMatchObject({ id: copy.id, ...kept });
    expect(fx.cfg.usageCaps).toEqual({ stops: "everything", server: { dailyUsd: 9 }, bots: { [bot.id]: { dailyUsd: 2 }, [copy.id]: { dailyUsd: 2 } } });
    fx.restart();
    expect(fx.store.bot(copy.id)).toMatchObject(kept);
  });

  it("leaves what was granted to the source alone", async () => {
    const fx = fixture();
    const copy = await fx.copyOf(fx.source({
      alwaysAllow: ["Bash"], xResearch: true, teamFilesEdit: true, outbound: { policy: "allow" }, browserProfile: "work", chiefOfStaff: true, managedSections: ["Lab"],
      folderAccess: { limited: false, folders: [{ path: "/work", write: true }] }, cwd: "/work", reportsTo: "ada@example.test",
    }));
    for (const field of ["alwaysAllow", "xResearch", "teamFilesEdit", "outbound", "browserProfile", "chiefOfStaff", "managedSections", "folderAccess", "cwd", "reportsTo"] as const) {
      expect(copy[field], field).toBeUndefined();
    }
  });

  it.each([
    [{ approvalMode: "ask" }, "ask"], [{ approvalMode: "edits" }, "edits"], [{ approvalMode: "auto" }, "auto"], [{ autoApprove: true }, "auto"],
    [{ approvalMode: "auto", computer: "local" }, "ask"], [{ approvalMode: "custom" }, "ask"], [{ approvalMode: "unknown" }, "ask"],
    [{ approvalMode: "full", approvalGrant: { requestId: "r", mode: "full", phase: "prepared" } }, "ask"], [{ approvalMode: "full" }, undefined], [{}, undefined],
  ])("starts a copy of %j at %s", async (fields, level) => {
    const fx = fixture();
    expect((await fx.copyOf(fx.source(fields as Partial<BotRecord>))).approvalMode).toBe(level);
  });

  it.each([true, false])("keeps a read-only folder read-only where the department may write (limited: %s)", async (limited) => {
    const fx = fixture();
    const readOnly = { path: "/data", write: false };
    const copy = await fx.copyOf(fx.source({ section: "Lab", folderAccess: { limited, folders: [readOnly, { path: "/work", write: true }] } }));
    expect(copy.folderAccess).toEqual({ limited, folders: [readOnly] });
    const effective = effectiveFolderAccess(copy.folderAccess, { name: "Lab", access: { limited: false, folders: [{ path: "/data", write: true }] } });
    expect(effective?.folders).toEqual([expect.objectContaining(readOnly)]);
  });

  it("makes no copy of a person's own Seira, for themselves or an admin, and none of a paused bot", async () => {
    const fx = fixture({ team: true });
    const seira = fx.source({ defaultBot: { person: "ada@example.test" } as BotRecord["defaultBot"] }, { createdBy: "ada@example.test" });
    const ada = session({ membershipAuthority: "team", email: "ada@example.test", pairedDevice: true }, ["admin", "client"]);
    for (const auth of [ada, member("ada@example.test"), OWNER]) expect((await fx.send(seira.id, undefined, auth)).status).toBe(403);
    const held: string[] = [];
    const paused = fixture({ held });
    const bot = paused.source();
    held.push(bot.id);
    expect((await paused.send(bot.id)).status).toBe(409);
    expect(paused.store.bots.filter((each) => each.createRetry)).toEqual([]);
  });

  it("makes a limited member no copy they could not use", async () => {
    const grant = { departments: new Map(), bots: new Map() } as { departments: Map<string, "view" | "chat">; bots: Map<string, "view" | "chat"> };
    const fx = fixture({ team: true, grant: grant as unknown as ResolvedGrant });
    const bot = fx.source({ visibility: "everyone", access: { everyone: "edit", people: {} } }, { section: "Lab", createdBy: "ada@example.test" });
    grant.bots.set(bot.id, "chat");
    const bea = member("bea@example.test");
    expect((await fx.send(bot.id, undefined, bea)).status).toBe(403);
    grant.departments.set("Lab", "view");
    expect((await fx.send(bot.id, undefined, bea)).status).toBe(403);
    grant.departments.set("Lab", "chat");
    expect((await fx.send(bot.id, undefined, bea)).status).toBe(201);
    expect((await fx.send(bot.id, undefined, bea)).status).toBe(200);
  });

  it("numbers the name after the bots its maker sees only", async () => {
    const fx = fixture({ team: true });
    fx.source({}, { name: "Payroll copy", createdBy: "ada@example.test" });
    const own = fx.source({}, { name: "Payroll", createdBy: "bea@example.test" });
    expect((await fx.copyOf(own, member("bea@example.test"))).name).toBe("Payroll copy");
  });

  it("answers a source that is missing or not this person's to read the same way, and makes nothing", async () => {
    const fx = fixture({ team: true });
    const hidden = fx.source({}, { createdBy: "ada@example.test" });
    const before = fx.store.bots.length;
    const refused = await fx.send(hidden.id, undefined, member("bea@example.test"));
    expect(refused).toEqual({ status: 404, body: { error: NO_SUCH_BOT } });
    expect(await fx.send("never-made", undefined, member("bea@example.test"))).toEqual(refused);
    expect(fx.store.bots).toHaveLength(before);
  });

  it("lets a team member copy only a bot they can edit, private to them and without apps shared more widely", async () => {
    const fx = fixture({ team: true });
    const shared = fx.source({ visibility: "everyone", access: { everyone: "view", people: { "bea@example.test": "edit" } }, composio: true, vpsAlias: "team-box", computer: "cloud" }, { createdBy: "ada@example.test" });
    expect((await fx.send(shared.id, undefined, member("cy@example.test"))).status).toBe(403);
    const copy = await fx.copyOf(shared, member("bea@example.test"));
    expect(copy).toMatchObject({ createdBy: "bea@example.test", access: { everyone: "none", people: {} }, composio: false, connectorTools: {}, mcpServers: [], computer: "off" });
    expect(copy.vpsAlias).toBeUndefined();
    const own = await fx.send(copy.id, undefined, member("ada@example.test"));
    expect(own.status, "the copy is not the source owner's").toBe(404);
  });

  it("keeps the app grants of a member's own private bot", async () => {
    const fx = fixture({ team: true });
    const own = fx.source({ mcpServers: ["notes"] }, { createdBy: "bea@example.test" });
    expect((await fx.copyOf(own, member("bea@example.test"))).mcpServers).toEqual(["notes"]);
  });

  it("refuses a session without the admin scope off a team, an ended session, and a companion that names no phone", async () => {
    const fx = fixture();
    const bot = fx.source();
    expect((await fx.send(bot.id, undefined, session({ pairedDevice: true }, ["client"]))).status).toBe(403);
    expect((await fx.send(bot.id, undefined, OWNER, { "x-seira-companion": "1" })).status).toBe(401);
    expect((await fx.send(bot.id, undefined, OWNER, { "x-seira-companion": "1", "x-seira-companion-device": "phone-1" })).status).toBe(201);
    const ended = fixture({ live: () => false });
    expect((await ended.send(ended.source().id)).status).toBe(401);
  });

  it("takes a retry key and nothing else", async () => {
    const fx = fixture();
    const bot = fx.source();
    const before = fx.store.bots.length;
    for (const body of [undefined, null, [], {}, { retryKey: "short" }, { retryKey: KEY, approvalMode: "full" }, { retryKey: KEY, name: "Mine" }]) {
      expect((await fx.send(bot.id, body ?? null)).status, JSON.stringify(body)).toBe(400);
    }
    expect(fx.store.bots).toHaveLength(before);
    expect(requiredScope("POST", `/api/bots/${bot.id}/duplicate`)).toBe("client");
    expect(requiredScope("PUT", `/api/bots/${bot.id}/duplicate`)).toBe("admin");
  });
});

describe("a duplicate request that fails or is sent again", () => {
  it("leaves no copy and no cap when the save fails, and the retry makes one", async () => {
    const fx = fixture({ caps: { bots: {} } });
    const bot = fx.source();
    fx.cfg.usageCaps!.bots![bot.id] = { dailyUsd: 2 };
    const before = fx.store.bots.length;
    const save = vi.spyOn(fx.store as unknown as { saveBots: () => void }, "saveBots").mockImplementationOnce(() => { throw new Error("disk full"); });
    await expect(fx.send(bot.id)).rejects.toThrow("disk full");
    save.mockRestore();
    expect(fx.store.bots).toHaveLength(before);
    expect(fx.cfg.usageCaps).toEqual({ bots: { [bot.id]: { dailyUsd: 2 } } });
    fx.restart();
    expect(fx.store.bots).toHaveLength(before);
    expect((await fx.send(bot.id)).status).toBe(201);
    expect(fx.store.bots).toHaveLength(before + 1);
  });

  it("makes nothing when the source's model is refused or the workspace is full", async () => {
    const refused = fixture({ model: () => ({ ok: false, status: 409, error: "Choose another model" }) });
    const bot = refused.source();
    expect((await refused.send(bot.id)).status).toBe(409);
    expect(refused.store.bots).toHaveLength(1);
    const full = fixture({ max: 1 });
    expect((await full.send(full.store.bots[0]?.id ?? full.source().id)).status).toBe(409);
  });

  it("returns the same copy for the same key, at once, after a restart and a day later", async () => {
    const fx = fixture();
    const bot = fx.source();
    const [first, second] = await Promise.all([fx.send(bot.id), fx.send(bot.id)]);
    expect([first.status, second.status]).toEqual([201, 200]);
    fx.restart();
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_400_000);
    const later = await fx.send(bot.id);
    now.mockRestore();
    expect(later.status).toBe(200);
    expect([second.body.bot.id, later.body.bot.id]).toEqual([first.body.bot.id, first.body.bot.id]);
    expect(later.body.bot.messages.length).toBeGreaterThan(0);
  });

  it("binds a key to its source and its sender", async () => {
    const fx = fixture({ team: true });
    const edit = { visibility: "everyone" as const, access: { everyone: "edit" as const, people: {} } };
    const one = fx.source(edit, { createdBy: "ada@example.test" });
    const two = fx.source(edit, { createdBy: "ada@example.test", name: "Other" });
    const ids = [await fx.copyOf(one, member("bea@example.test")), await fx.copyOf(two, member("bea@example.test")), await fx.copyOf(one, member("cy@example.test"))].map((bot) => bot.id);
    expect(new Set(ids).size).toBe(3);
  });

  it("refuses a retry once the source or the copy is no longer this person's to read", async () => {
    const fx = fixture({ team: true });
    const bea = member("bea@example.test");
    const shared = fx.source({ visibility: "everyone", access: { everyone: "edit", people: {} } }, { createdBy: "ada@example.test" });
    const copy = await fx.copyOf(shared, bea);
    const before = fx.store.bots.length;
    fx.store.patchBot(copy.id, { visibility: "admins" });
    expect(await fx.send(shared.id, undefined, bea)).toEqual({ status: 404, body: { error: NO_SUCH_BOT } });
    fx.store.patchBot(shared.id, { visibility: "admins" });
    expect((await fx.send(shared.id, undefined, bea)).status).toBe(404);
    expect(fx.store.bots).toHaveLength(before);
  });
});

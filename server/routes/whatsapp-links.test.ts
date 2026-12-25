import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AdminActionRow } from "../admin-activity.ts";
import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import type { WhatsAppHost } from "../whatsapp/host.ts";
import type { WhatsAppLinks } from "../whatsapp/links.ts";
import type { WhatsAppNumberSettings } from "../whatsapp/number-settings.ts";
import type { WhatsAppNumbers } from "../whatsapp/numbers.ts";
import { dispatchRoutes } from "./table.ts";
import { createWhatsAppLinkRoutes } from "./whatsapp-links.ts";

const ADMIN: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const MEMBER = { kind: "session", via: "cookie", scopes: ["client"], session: { id: "m", scopes: ["client"] } } as never as RequestAuth;
const LINKS = "/api/whatsapp/links";
const NUMBERS = "/api/whatsapp/numbers";
const SETUP = `${NUMBERS}/n1/setup`;
const CODE = "K7QD-2PXM";
const PHONE = "+15550100505";
const RULE = "r_0123456789abcdef0123";
const CHAT = "c_0123456789abcdef0123";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const run of cleanup.splice(0)) await run(); });

type Options = { enabled?: boolean; available?: boolean; owner?: boolean; auth?: RequestAuth; running?: boolean; links?: Partial<WhatsAppLinks>; numbers?: Partial<WhatsAppNumbers>; settings?: Partial<WhatsAppNumberSettings>; connection?: WhatsAppHost["connection"]; clearMedia?: WhatsAppHost["clearMedia"] };

async function setup({ enabled = true, available = true, owner = true, auth = ADMIN, running = true, links: over = {}, numbers: overNumbers = {}, settings: overSettings = {}, connection: details = () => ({ lastSeenAt: 5 }), clearMedia: clear = () => "cleared" }: Options = {}) {
  const links = {
    start: vi.fn((_person: string, _request: unknown, onLinked?: () => void) => {
      onLinked?.();
      return { id: "L1", phase: "waiting" as const };
    }),
    read: vi.fn((_person: string, id: string) => (id === "L1" ? { phase: "code" as const, method: "code" as const, code: CODE, expiresInMs: 1 } : undefined)),
    cancel: vi.fn((_person: string, id: string) => id === "L1"),
    setUp: vi.fn(() => "saved" as const),
    stop: vi.fn(),
    ...over,
  };
  const numbers = {
    list: vi.fn(() => []),
    has: vi.fn(() => true),
    remove: vi.fn(() => "removed" as const),
    ...overNumbers,
  };
  const connection = vi.fn(details);
  const clearMedia = vi.fn(clear);
  const settings = { change: vi.fn(() => "saved" as const), holder: vi.fn(() => "saved" as const), rule: vi.fn(() => "saved" as const), keepPrivate: vi.fn(() => "saved" as const), stop: vi.fn(), ...overSettings };
  const rows: Omit<AdminActionRow, "at" | "actor">[] = [];
  const routes = [createWhatsAppLinkRoutes({
    enabled: () => enabled, available: () => available, owner: () => owner, person: () => "ada",
    host: { links: () => (running ? (links as unknown as WhatsAppLinks) : undefined), numbers: () => (running ? numbers : undefined), settings: () => (running ? settings : undefined), connection: (id) => (running ? connection(id) : "not_running"), clearMedia: (id) => (running ? clearMedia(id) : "not_running") }, record: (_auth, row) => void rows.push(row),
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (!(await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody }))) json(res, 404, { passed: true });
    } catch (error) {
      json(res, (error as { status?: number }).status ?? 500, { error: String(error) });
    }
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  cleanup.push(() => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }));
  const call = async (method: string, path: string, body: unknown = {}, type = "application/json") => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method, ...(method === "GET" ? {} : { headers: { "content-type": type }, body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) as Record<string, unknown>, text, cache: response.headers.get("cache-control") };
  };
  const touched = () => [links.start, links.read, links.cancel, links.setUp, numbers.list, numbers.remove, settings.change, settings.holder, settings.rule, connection, clearMedia].flatMap((fn): unknown[] => vi.mocked<(...args: never[]) => unknown>(fn).mock.calls);
  return { call, links, numbers, settings, rows, clearMedia, touched };
}

/** Every request of these routes, each one valid. */
const REQUESTS = [
  ["POST", LINKS, { method: "qr" }],
  ["GET", `${LINKS}/L1`, undefined],
  ["DELETE", `${LINKS}/L1`, {}],
  ["PUT", SETUP, { holder: null }],
  ["GET", NUMBERS, undefined],
  ["PATCH", `${NUMBERS}/n1`, { name: "Shop" }],
  ["POST", `${NUMBERS}/n1/holders`, { action: "remove", kind: "bot", id: "b1" }],
  ["POST", `${NUMBERS}/n1/rules`, { action: "remove", rule: RULE }],
  ["GET", `${NUMBERS}/n1/connection`, undefined],
  ["DELETE", `${NUMBERS}/n1`, {}],
  ["DELETE", `${NUMBERS}/n1/media`, {}],
] as const;

describe("who may link a number", () => {
  it.each([
    ["without the preview", { enabled: false }, 404, "not_available"],
    ["without the admin scope", { auth: MEMBER }, 403, "forbidden"],
    ["on a server of several people", { available: false }, 403, "not_available_here"],
    ["as an admin who is not the owner", { owner: false }, 403, "forbidden"],
  ] satisfies [string, Options, number, string][])("refuses every request %s", async (_name, options, status, code) => {
    const { call, touched } = await setup(options);
    for (const [method, path, body] of REQUESTS) expect(await call(method, path, body), `${method} ${path}`).toMatchObject({ status, body: { code } });
    expect(touched()).toEqual([]);
  });

  it("needs the admin scope before the request gets here", () => {
    for (const [method, path] of REQUESTS) expect(requiredScope(method, path), path).toBe("admin");
  });
});

it("lets nothing keep an answer", async () => {
  const { call } = await setup();
  for (const [method, path, body] of REQUESTS) expect((await call(method, path, body)).cache, `${method} ${path}`).toBe("no-store");
  expect((await call("GET", `${LINKS}/other`)).cache).toBe("no-store");
});

it("starts a link for the person who asks, reads it and cancels it", async () => {
  const { call, links, rows } = await setup();
  expect(await call("POST", LINKS, { method: "qr" })).toMatchObject({ status: 201, body: { id: "L1", phase: "waiting" } });
  await call("POST", LINKS, { method: "code", phone: "+1 (555) 010-0505" });
  expect(vi.mocked(links.start).mock.calls.map(([person, request]) => [person, request])).toEqual([["ada", { method: "qr" }], ["ada", { method: "code", phone: "+15550100505" }]]);
  expect(await call("GET", `${LINKS}/L1`)).toMatchObject({ status: 200, body: { code: CODE } });
  expect(await call("DELETE", `${LINKS}/L1`)).toMatchObject({ status: 200, body: { ok: true } });
  expect(links.read).toHaveBeenCalledWith("ada", "L1");
  expect(links.cancel).toHaveBeenCalledWith("ada", "L1");
  expect(rows).toEqual(Array(2).fill({ category: "engine", action: "whatsapp.link", target: { kind: "app", name: "WhatsApp" } }));
});

it("answers a link of another person as one that does not exist", async () => {
  const { call } = await setup({ links: { read: () => undefined, cancel: () => false } });
  const other = await call("GET", `${LINKS}/L1`);
  expect(other).toMatchObject({ status: 404, body: { code: "no_link" } });
  expect((await call("GET", `${LINKS}/never`)).text).toBe(other.text);
  expect((await call("DELETE", `${LINKS}/L1`)).text).toBe(other.text);
});

it("saves the name and the holder", async () => {
  const { call, links } = await setup();
  const setUp = { name: " Corner shop ", holder: { kind: "department", id: "Care", scope: "new", pick: "turns" } };
  expect((await call("PUT", SETUP, setUp)).status).toBe(200);
  expect(links.setUp).toHaveBeenCalledWith("n1", { ...setUp, name: "Corner shop" });
});

it.each([["no_number", 404], ["no_holder", 409], ["already_set", 409]] as const)("says why it cannot save: %s", async (result, status) => {
  const { call } = await setup({ links: { setUp: () => result } });
  expect(await call("PUT", SETUP, { holder: null })).toMatchObject({ status, body: { code: result } });
});

it("refuses a wrong method, type and body, and does not repeat the phone number", async () => {
  const { call, touched } = await setup();
  expect((await call("GET", LINKS)).status).toBe(405);
  expect((await call("PUT", `${LINKS}/L1`)).status).toBe(405);
  expect((await call("POST", SETUP)).status).toBe(405);
  for (const [method, path] of [["POST", LINKS], ["PUT", SETUP]] as const) expect((await call(method, path, { method: "qr", holder: null }, "text/plain")).status).toBe(415);
  const wrong = await call("POST", LINKS, { method: "code", phone: "555 010 0505" });
  expect(wrong).toMatchObject({ status: 400, body: { code: "bad_phone" } });
  expect(wrong.text).not.toContain("0505");
  for (const body of [{}, { method: "sms" }, { method: "code" }, { method: "qr", number: "a/b" }, { method: "qr", phone: PHONE }]) expect((await call("POST", LINKS, body)).status, JSON.stringify(body)).toBe(400);
  for (const body of [{}, { name: "", holder: null }, { name: "x".repeat(61), holder: null }, { holder: { kind: "bot", id: "b1", scope: "all", role: "read" } }, { holder: { kind: "bot", id: "b1", scope: "some" } }]) expect((await call("PUT", SETUP, body)).status, JSON.stringify(body)).toBe(400);
  expect((await call("POST", LINKS, { method: "code", phone: "1".repeat(5_000) })).status).toBe(413);
  expect(await call("GET", `${LINKS}/a/b`)).toMatchObject({ body: { passed: true } });
  expect(touched()).toEqual([]);
});

it("says when WhatsApp does not run, when too many links are open and when a link cannot start", async () => {
  const stopped = await setup({ running: false });
  expect(await stopped.call("POST", LINKS, { method: "qr" })).toMatchObject({ status: 409, body: { code: "not_running" } });
  expect(await stopped.call("PUT", SETUP, { holder: null })).toMatchObject({ status: 409, body: { code: "not_running" } });
  for (const [method, path] of REQUESTS.slice(1, 3)) expect(await stopped.call(method, path)).toMatchObject({ status: 404, body: { code: "no_link" } });
  for (const [result, status] of [["busy", 409], ["failed", 500]] as const) {
    const { call } = await setup({ links: { start: () => result } });
    expect(await call("POST", LINKS, { method: "qr" })).toMatchObject({ status, body: { code: result } });
  }
});

describe("the linked numbers", () => {
  const record = { id: "n1", phone: PHONE, status: { state: "signed_out" }, holders: [], rules: [], groups: "mentioned", privateCount: 0, dailyLimit: 30 } as const;

  it("gives the list, renames one number and removes one", async () => {
    const { call, numbers, settings, rows } = await setup({ numbers: { list: () => [record] } });
    expect(await call("GET", NUMBERS)).toMatchObject({ status: 200, body: { numbers: [record] } });
    expect(await call("PATCH", `${NUMBERS}/n1`, { name: "  Corner shop " })).toMatchObject({ status: 200, body: { ok: true } });
    expect(settings.change).toHaveBeenCalledWith("n1", { name: "Corner shop" });
    expect(rows).toEqual([]);
    expect(await call("DELETE", `${NUMBERS}/n1`)).toMatchObject({ status: 200, body: { ok: true } });
    expect(numbers.remove).toHaveBeenCalledWith("n1");
    // The row names no number, no phone and no person of a chat.
    expect(rows).toEqual([{ category: "engine", action: "whatsapp.remove", target: { kind: "app", name: "WhatsApp" } }]);
  });

  it("says why it changed nothing, and writes no Activity row", async () => {
    const none = await setup({ numbers: { remove: () => "no_number" }, settings: { change: () => "no_number" } });
    expect(await none.call("PATCH", `${NUMBERS}/n1`, { name: "Shop" })).toMatchObject({ status: 404, body: { code: "no_number" } });
    expect(await none.call("DELETE", `${NUMBERS}/n1`)).toMatchObject({ status: 404, body: { code: "no_number" } });
    const broken = await setup({ numbers: { remove: () => "failed" } });
    expect(await broken.call("DELETE", `${NUMBERS}/n1`)).toMatchObject({ status: 500, body: { code: "failed" } });
    const stopped = await setup({ running: false });
    for (const [method, path, body] of REQUESTS.slice(4)) expect(await stopped.call(method, path, body)).toMatchObject({ status: 409, body: { code: "not_running" } });
    expect([...none.rows, ...broken.rows, ...stopped.rows]).toEqual([]);
  });

  it("refuses a wrong method, type and name", async () => {
    const { call, touched } = await setup();
    expect((await call("POST", NUMBERS)).status).toBe(405);
    expect((await call("GET", `${NUMBERS}/n1`)).status).toBe(405);
    expect((await call("PATCH", `${NUMBERS}/n1`, { name: "Shop" }, "text/plain")).status).toBe(415);
    for (const body of [{}, { name: " " }, { name: "x".repeat(61) }, { name: "Shop", holders: [] }]) expect((await call("PATCH", `${NUMBERS}/n1`, body)).status, JSON.stringify(body)).toBe(400);
    expect(await call("DELETE", `${NUMBERS}/a.b`)).toMatchObject({ body: { passed: true } });
    expect(touched()).toEqual([]);
  });

  it("changes when bots answer in groups and how many chats a bot may start", async () => {
    const { call, settings, rows } = await setup();
    expect((await call("PATCH", `${NUMBERS}/n1`, { groups: "never", dailyLimit: 0 })).status).toBe(200);
    expect(rows).toEqual([{ category: "engine", action: "whatsapp.number", target: { kind: "app", name: "WhatsApp" } }]);
    expect(vi.mocked(settings.change).mock.calls).toEqual([["n1", { groups: "never", dailyLimit: 0 }]]);
    for (const body of [{ groups: "sometimes" }, { dailyLimit: -1 }, { dailyLimit: 101 }, { dailyLimit: 1.5 }, { dailyLimit: "5" }, { privateChats: [] }]) expect((await call("PATCH", `${NUMBERS}/n1`, body)).status, JSON.stringify(body)).toBe(400);
    expect(settings.change).toHaveBeenCalledOnce();
  });

  it("adds, changes and removes a holder, and writes an Activity row without a name", async () => {
    const { call, settings, rows } = await setup();
    const changes = [
      { action: "add", kind: "bot", id: "b1", role: "answers", scope: "chosen", chats: ["c_0123456789abcdef0123"] },
      { action: "change", kind: "department", id: "../Sales", role: "read", scope: "all", pick: "turns" },
      { action: "remove", kind: "department", id: "../Sales" },
    ];
    for (const change of changes) expect(await call("POST", `${NUMBERS}/n1/holders`, change)).toMatchObject({ status: 200, body: { ok: true }, cache: "no-store" });
    expect(vi.mocked(settings.holder).mock.calls).toEqual(changes.map((change) => ["n1", change]));
    expect(rows).toEqual(changes.map(() => ({ category: "engine", action: "whatsapp.holders", target: { kind: "app", name: "WhatsApp" } })));
  });

  it("refuses a holder that is not complete, and says why one could not be saved", async () => {
    const { call, touched } = await setup();
    const bot = { action: "add", kind: "bot", id: "b1", role: "answers", scope: "all" };
    const wrong = [
      {}, { ...bot, action: "remove" }, { ...bot, id: "" }, { ...bot, role: "owner" }, { ...bot, scope: "some" }, { ...bot, pick: "free" }, { ...bot, members: ["b2"] },
      { ...bot, kind: "department" }, { ...bot, chats: [] }, { ...bot, scope: "chosen" }, { ...bot, scope: "chosen", chats: ["1555010001@s.whatsapp.net"] },
      { ...bot, scope: "chosen", chats: Array(1_001).fill("c_0123456789abcdef0123") },
    ];
    for (const body of wrong) expect((await call("POST", `${NUMBERS}/n1/holders`, body)).status, JSON.stringify(body).slice(0, 120)).toBe(400);
    expect((await call("PUT", `${NUMBERS}/n1/holders`, bot)).status).toBe(405);
    expect((await call("POST", `${NUMBERS}/n1/holders`, bot, "text/plain")).status).toBe(415);
    expect(touched()).toEqual([]);
    for (const [result, status] of [["no_number", 404], ["no_holder", 409], ["taken", 409], ["gone", 409], ["no_chat", 409]] as const) {
      const refused = await setup({ settings: { holder: () => result } });
      expect(await refused.call("POST", `${NUMBERS}/n1/holders`, bot)).toMatchObject({ status, body: { code: result } });
      expect(refused.rows).toEqual([]);
    }
  });

  it("adds, changes, moves and removes a rule, and writes an Activity row without a name", async () => {
    const { call, settings, rows } = await setup();
    const changes = [
      { action: "add", holder: "b1", chats: [CHAT] },
      { action: "change", rule: RULE, holder: "../Sales", mentions: ["Ana", "Ben"] },
      { action: "move", rule: RULE, before: null },
      { action: "move", rule: RULE, before: "r_9999456789abcdef0123" },
      { action: "remove", rule: RULE },
    ];
    for (const change of changes) expect(await call("POST", `${NUMBERS}/n1/rules`, change)).toMatchObject({ status: 200, body: { ok: true }, cache: "no-store" });
    expect(vi.mocked(settings.rule).mock.calls).toEqual(changes.map((change) => ["n1", change]));
    expect(rows).toEqual(changes.map(() => ({ category: "engine", action: "whatsapp.rules", target: { kind: "app", name: "WhatsApp" } })));
  });

  it("refuses a rule that is not complete or too large, and says why one could not be saved", async () => {
    const { call, touched } = await setup();
    const add = { action: "add", holder: "b1", mentions: ["Ana"] };
    const wrong = [
      {}, { ...add, holder: "" }, { ...add, chats: [CHAT] }, { action: "add", holder: "b1" }, { ...add, rule: RULE }, { ...add, mentions: [] }, { ...add, mentions: [" @ "] }, { ...add, mentions: ["a".repeat(61)] },
      { ...add, mentions: Array.from({ length: 11 }, (_, index) => `n${index}`) }, { action: "add", holder: "b1", chats: [] }, { action: "add", holder: "b1", chats: ["1555010001@s.whatsapp.net"] }, { action: "add", holder: "b1", chats: Array(101).fill(CHAT) },
      { ...add, action: "change" }, { ...add, action: "change", rule: "0" }, { action: "move", rule: RULE }, { action: "move", rule: RULE, before: 0 }, { action: "remove" }, { action: "remove", rule: RULE, holder: "b1" },
    ];
    for (const body of wrong) expect((await call("POST", `${NUMBERS}/n1/rules`, body)).status, JSON.stringify(body).slice(0, 120)).toBe(400);
    expect((await call("PUT", `${NUMBERS}/n1/rules`, add)).status).toBe(405);
    expect((await call("POST", `${NUMBERS}/n1/rules`, add, "text/plain")).status).toBe(415);
    expect(touched()).toEqual([]);
    for (const [result, status] of [["no_number", 404], ["no_holder", 409], ["taken", 409], ["gone", 409], ["no_chat", 409], ["full", 409]] as const) {
      const refused = await setup({ settings: { rule: () => result } });
      expect(await refused.call("POST", `${NUMBERS}/n1/rules`, add)).toMatchObject({ status, body: { code: result } });
      expect(refused.rows).toEqual([]);
    }
  });

  it("gives what is known about a connection and clears the downloaded files", async () => {
    const { call, clearMedia, rows } = await setup();
    expect(await call("GET", `${NUMBERS}/n1/connection`)).toMatchObject({ status: 200, body: { lastSeenAt: 5 }, cache: "no-store" });
    expect((await call("POST", `${NUMBERS}/n1/connection`)).status).toBe(405);
    const none = await setup({ connection: () => "no_number" });
    expect(await none.call("GET", `${NUMBERS}/n1/connection`)).toMatchObject({ status: 404, body: { code: "no_number" } });
    expect(await call("DELETE", `${NUMBERS}/n1/media`)).toMatchObject({ status: 200, body: { ok: true }, cache: "no-store" });
    expect(clearMedia.mock.calls).toEqual([["n1"]]);
    expect((await call("GET", `${NUMBERS}/n1/media`)).status).toBe(405);
    expect(rows).toEqual([]);
    for (const [result, status] of [["not_running", 409], ["no_number", 404], ["failed", 500]] as const) {
      const refused = await setup({ clearMedia: () => result });
      expect(await refused.call("DELETE", `${NUMBERS}/n1/media`)).toMatchObject({ status, body: { code: result } });
      expect(refused.rows).toEqual([]);
    }
  });

  it("links a number again, or says why it cannot", async () => {
    const { call, links } = await setup();
    expect((await call("POST", LINKS, { method: "code", phone: PHONE, number: "n1" })).status).toBe(201);
    expect(vi.mocked(links.start).mock.calls[0]!.slice(0, 2)).toEqual(["ada", { method: "code", phone: PHONE, number: "n1" }]);
    for (const [result, status] of [["no_number", 404], ["not_signed_out", 409]] as const) {
      const refused = await setup({ links: { start: () => result } });
      expect(await refused.call("POST", LINKS, { method: "qr", number: "n1" })).toMatchObject({ status, body: { code: result } });
    }
  });
});

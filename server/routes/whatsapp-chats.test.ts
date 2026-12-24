import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import type { UnsendResult } from "../whatsapp/host.ts";
import type { KeepPrivateResult } from "../whatsapp/number-settings.ts";
import { dispatchRoutes } from "./table.ts";
import { createWhatsAppChatRoutes } from "./whatsapp-chats.ts";

const ADMIN: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const MEMBER = { kind: "session", via: "cookie", scopes: ["client"], session: { scopes: ["client"] } } as never as RequestAuth;
const CHAT = "1555010001@s.whatsapp.net";
const PATH = `/api/whatsapp/numbers/n1/chats/${encodeURIComponent(CHAT)}/answer-now`;

const ID = "c_0123456789abcdef0123";
const PAGE = { chat: { id: ID, kind: "direct" as const, at: 1, unread: 0, waiting: false, private: false }, messages: [], more: false, seen: 7 };
const LIST = "/api/whatsapp/numbers/n1/chats";
const REQUESTS = [["GET", LIST], ["GET", `${LIST}/${ID}/messages`], ["POST", `${LIST}/${ID}/seen`], ["POST", `${LIST}/${ID}/private`], ["POST", `${LIST}/${ID}/older`], ["POST", PATH], ["POST", PATH.replace("answer-now", "messages/3EB0AB/unsend")]] as const;

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const run of cleanup.splice(0)) await run(); });

async function setup({ enabled = true, auth = ADMIN, result = "ended" as "ended" | "no_chat" | "not_running", unsent = "unsent" as UnsendResult, available = true, owner = true, running = true, kept = "saved" as KeepPrivateResult } = {}) {
  const endQuiet = vi.fn((_number: string, _chat: string) => result);
  const unsend = vi.fn(async (_number: string, _chat: string, _message: string) => unsent);
  const inbox = {
    list: vi.fn((number: string) => (number === "n1" ? { chats: [], more: false } : undefined)),
    read: vi.fn((_number: string, id: string) => (id === ID ? PAGE : undefined)),
    see: vi.fn((_number: string, id: string) => id === ID),
    chatOf: () => undefined,
  };
  const settings = { change: vi.fn(), holder: vi.fn(), keepPrivate: vi.fn((_number: string, _chat: string, _on: boolean) => kept), stop: vi.fn() };
  const older = { ask: vi.fn((_number: string, id: string) => (id === ID ? Promise.resolve("none" as const) : undefined)) };
  const rows: unknown[] = [];
  const routes = [createWhatsAppChatRoutes({ enabled: () => enabled, available: () => available, owner: () => owner, host: { endQuiet, unsend, inbox: () => (running ? inbox : undefined), older: () => (running ? older : undefined), settings: () => (running ? settings : undefined) }, record: (_auth, row) => void rows.push(row) })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!(await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody }))) json(res, 404, { passed: true });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  cleanup.push(() => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }));
  const call = async (path = PATH, method = "POST", type = "application/json", body: unknown = {}) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method, ...(method === "GET" ? {} : { headers: { "content-type": type }, body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as Record<string, unknown>, cache: response.headers.get("cache-control") };
  };
  return { call, endQuiet, unsend, inbox, older, settings, rows };
}

it("lets bots answer now in one chat", async () => {
  const { call, endQuiet } = await setup();
  expect(await call()).toMatchObject({ status: 200, body: { ok: true } });
  expect(endQuiet.mock.calls).toEqual([["n1", CHAT]]);
});

it("does not exist without the preview, and needs the admin scope", async () => {
  expect(requiredScope("POST", PATH)).toBe("admin");
  const off = await setup({ enabled: false }), member = await setup({ auth: MEMBER });
  expect(await off.call()).toMatchObject({ status: 404, body: { code: "not_available" } });
  expect((await member.call()).status).toBe(403);
  expect([off.endQuiet, member.endQuiet].flatMap((fn) => fn.mock.calls)).toEqual([]);
});

it("refuses another method, another content type, a broken address and another path", async () => {
  const { call, endQuiet } = await setup();
  expect((await call(PATH, "GET")).status).toBe(405);
  expect((await call(PATH, "POST", "text/plain")).status).toBe(415);
  expect((await call("/api/whatsapp/numbers/n1/chats/%E0/answer-now")).status).toBe(400);
  expect((await call("/api/whatsapp/numbers/n1/chats/x")).body).toEqual({ passed: true });
  expect(endQuiet).not.toHaveBeenCalled();
});

it("asks the phone for older messages of one chat", async () => {
  const path = `${LIST}/${ID}/older`;
  const { call, older } = await setup();
  expect(await call(path)).toEqual({ status: 200, body: { result: "none" }, cache: "no-store" });
  expect(older.ask.mock.calls).toEqual([["n1", ID]]);
  expect((await call(path, "GET")).status).toBe(405);
  expect((await call(path, "POST", "text/plain")).status).toBe(415);
  expect(await call(path.replace(ID, "c_00000000000000000000"))).toMatchObject({ status: 404, body: { code: "no_chat" } });
  expect(older.ask).toHaveBeenCalledTimes(2);
  expect(await (await setup({ running: false })).call(path)).toMatchObject({ status: 409, body: { code: "not_running" } });
});

describe("unsend", () => {
  const path = PATH.replace("answer-now", "messages/3EB0AB/unsend");

  it("deletes one message for everyone, with the same guards", async () => {
    expect(requiredScope("POST", path)).toBe("admin");
    const { call, unsend, endQuiet } = await setup();
    expect(await call(path)).toMatchObject({ status: 200, body: { ok: true } });
    expect(unsend.mock.calls).toEqual([["n1", CHAT, "3EB0AB"]]);
    expect(endQuiet).not.toHaveBeenCalled();
    expect((await call(path, "GET")).status).toBe(405);
    expect((await call(path, "POST", "text/plain")).status).toBe(415);
    expect((await call(path.replace("3EB0AB", "a%20b"))).body).toEqual({ passed: true });
    const off = await setup({ enabled: false }), member = await setup({ auth: MEMBER });
    expect((await off.call(path)).status).toBe(404);
    expect((await member.call(path)).status).toBe(403);
    expect([unsend, off.unsend, member.unsend].map((fn) => fn.mock.calls.length)).toEqual([1, 0, 0]);
  });

  it.each([["no_message", 404], ["too_late", 409], ["failed", 502], ["not_running", 409]] as const)("says why not: %s", async (unsent, status) => {
    expect(await (await setup({ unsent })).call(path)).toMatchObject({ status, body: { code: unsent } });
  });
});

it("says when there is no such chat and when WhatsApp is not running", async () => {
  expect(await (await setup({ result: "no_chat" })).call()).toMatchObject({ status: 404, body: { code: "no_chat" } });
  expect(await (await setup({ result: "not_running" })).call()).toMatchObject({ status: 409, body: { code: "not_running" } });
});

describe("who may read the chats", () => {
  it.each([
    ["without the preview", { enabled: false }, 404, "not_available"],
    ["without the admin scope", { auth: MEMBER }, 403, "forbidden"],
    ["on a server of several people", { available: false }, 403, "not_available_here"],
    ["as an admin who is not the owner", { owner: false }, 403, "forbidden"],
  ] as const)("refuses every request %s", async (_name, options, status, code) => {
    const { call, inbox, endQuiet, unsend } = await setup(options as Parameters<typeof setup>[0]);
    for (const [method, path] of REQUESTS) expect(await call(path, method, undefined, { seen: 1 }), `${method} ${path}`).toMatchObject({ status, body: { code }, cache: "no-store" });
    for (const fn of [inbox.list, inbox.read, inbox.see, endQuiet, unsend]) expect(fn).not.toHaveBeenCalled();
  });

  it("needs the admin scope before the request gets here", () => {
    for (const [method, path] of REQUESTS) expect(requiredScope(method, path), path).toBe("admin");
  });
});

describe("the chats of a number", () => {
  it("come by chip and in pages", async () => {
    const { call, inbox } = await setup();
    expect(await call(LIST, "GET")).toEqual({ status: 200, body: { chats: [], more: false }, cache: "no-store" });
    await call(`${LIST}?filter=waiting&limit=200`, "GET");
    expect(inbox.list.mock.calls).toEqual([["n1", "all", 50], ["n1", "waiting", 200]]);
    expect(await call(LIST.replace("n1", "n2"), "GET")).toMatchObject({ status: 404, body: { code: "no_number" } });
  });

  it.each(["filter=mine", "filter=", "limit=0", "limit=-1", "limit=x", "limit=3201", "limit=1e3", "limit="])("are refused for %s", async (query) => {
    const { call, inbox } = await setup();
    for (const path of [LIST, `${LIST}/${ID}/messages`]) expect((await call(`${path}?${query}`, "GET")).status).toBe(400);
    expect(inbox.list).not.toHaveBeenCalled();
    expect(inbox.read).not.toHaveBeenCalled();
  });
});

describe("one chat", () => {
  it("gives its messages, or says that there is no such chat", async () => {
    const { call, inbox } = await setup();
    expect(await call(`${LIST}/${ID}/messages?limit=100`, "GET")).toEqual({ status: 200, body: PAGE, cache: "no-store" });
    expect(inbox.read.mock.calls).toEqual([["n1", ID, 100]]);
    expect(await call(`${LIST}/c_ffffffffffffffffffff/messages`, "GET")).toMatchObject({ status: 404, body: { code: "no_chat" } });
    expect((await call(`${LIST}/${encodeURIComponent(CHAT)}/messages`, "GET")).body).toEqual({ passed: true });
  });

  it("is read up to the message that the person saw", async () => {
    const { call, inbox } = await setup();
    const path = `${LIST}/${ID}/seen`;
    expect(await call(path, "POST", undefined, { seen: 7 })).toMatchObject({ status: 200, body: { ok: true } });
    expect(inbox.see.mock.calls).toEqual([["n1", ID, 7]]);
    expect((await call(path, "POST", "text/plain", { seen: 7 })).status).toBe(415);
    for (const body of [{}, { seen: -1 }, { seen: 1.5 }, { seen: "7" }, { seen: 7, more: 1 }]) expect((await call(path, "POST", undefined, body)).status).toBe(400);
    expect((await call(path, "GET")).status).toBe(405);
    expect((await call(LIST)).status).toBe(405);
    expect(inbox.see).toHaveBeenCalledTimes(1);
    expect(await call(path.replace(ID, "c_ffffffffffffffffffff"), "POST", undefined, { seen: 7 })).toMatchObject({ status: 404, body: { code: "no_chat" } });
  });

  it("says when WhatsApp is not running", async () => {
    const { call } = await setup({ running: false });
    for (const [method, path] of REQUESTS.slice(0, 3)) expect(await call(path, method, undefined, { seen: 1 })).toMatchObject({ status: 409, body: { code: "not_running" } });
  });
});

it("turns Keep private on and off, and writes an Activity row without the chat", async () => {
  const { call, settings, rows } = await setup();
  const path = `${LIST}/${ID}/private`;
  for (const on of [true, false]) expect(await call(path, "POST", "application/json", { on })).toMatchObject({ status: 200, body: { ok: true }, cache: "no-store" });
  expect(settings.keepPrivate.mock.calls).toEqual([["n1", ID, true], ["n1", ID, false]]);
  expect(rows).toEqual(["whatsapp.private", "whatsapp.private_off"].map((action) => ({ category: "engine", action, target: { kind: "app", name: "WhatsApp" } })));
  for (const body of [{}, { on: "yes" }, { on: true, chat: CHAT }]) expect((await call(path, "POST", "application/json", body)).status).toBe(400);
  expect((await call(path, "GET")).status).toBe(405);
  expect(settings.keepPrivate).toHaveBeenCalledTimes(2);
  for (const [kept, status] of [["no_number", 404], ["no_chat", 404], ["failed", 500]] as const) {
    const refused = await setup({ kept });
    expect(await refused.call(path, "POST", "application/json", { on: true })).toMatchObject({ status, body: { code: kept } });
    expect(refused.rows).toEqual([]);
  }
  expect(await (await setup({ running: false })).call(path, "POST", "application/json", { on: true })).toMatchObject({ status: 409, body: { code: "not_running" } });
});

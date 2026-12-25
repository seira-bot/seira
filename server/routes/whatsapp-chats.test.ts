import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import type { WhatsAppFileResult, WhatsAppHost } from "../whatsapp/host.ts";
import type { KeepPrivateResult } from "../whatsapp/number-settings.ts";
import type { HandToResult, UnsendResult } from "../whatsapp/person-actions.ts";
import { dispatchRoutes } from "./table.ts";
import { createWhatsAppChatRoutes, safeWhatsAppFileType, whatsAppFileDisposition } from "./whatsapp-chats.ts";

const ADMIN: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const MEMBER = { kind: "session", via: "cookie", scopes: ["client"], session: { scopes: ["client"] } } as never as RequestAuth;
const CHAT = "1555010001@s.whatsapp.net";
const ID = "c_0123456789abcdef0123";
const PATH = `/api/whatsapp/numbers/n1/chats/${ID}/answer-now`;
const PAGE = { chat: { id: ID, kind: "direct" as const, at: 1, unread: 0, waiting: false, private: false }, messages: [], more: false, seen: 7 };
const LIST = "/api/whatsapp/numbers/n1/chats";
const FILE_PATH = `${LIST}/${ID}/messages/12/file`;
const REQUESTS = [["GET", LIST], ["GET", `${LIST}/${ID}/messages`], ["POST", `${LIST}/${ID}/seen`], ["POST", `${LIST}/${ID}/private`], ["POST", `${LIST}/${ID}/older`], ["POST", PATH], ["POST", PATH.replace("answer-now", "messages/12/unsend")], ["POST", PATH.replace("answer-now", "hand-to")], ["GET", FILE_PATH]] as const;

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const run of cleanup.splice(0)) await run(); });

type Options = {
  enabled?: boolean;
  auth?: RequestAuth;
  result?: "ended" | "no_chat";
  handed?: HandToResult;
  unsent?: UnsendResult;
  available?: boolean;
  owner?: boolean;
  running?: boolean;
  kept?: KeepPrivateResult;
  file?: (number: string, chat: string, message: number) => Promise<WhatsAppFileResult>;
};

async function setup({ enabled = true, auth = ADMIN, result = "ended", handed = "handed", unsent = "unsent", available = true, owner = true, running = true, kept = "saved", file: answer = async (): Promise<WhatsAppFileResult> => ({ ok: false, error: "not_found" }) }: Options = {}) {
  const endQuiet = vi.fn((_number: string, _chat: string) => result);
  const unsend = vi.fn(async (_number: string, _chat: string, _message: number) => unsent);
  const handTo = vi.fn((_number: string, _chat: string, _to: unknown) => handed);
  const file = vi.fn(answer);
  const inbox = {
    list: vi.fn((number: string) => (number === "n1" ? { chats: [], more: false } : undefined)),
    read: vi.fn((_number: string, id: string) => (id === ID ? PAGE : undefined)),
    see: vi.fn((_number: string, id: string) => id === ID),
    chatOf: () => undefined,
    chatsOf: () => new Map<string, string>(),
    message: vi.fn(() => undefined),
  };
  const settings = { change: vi.fn(), holder: vi.fn(), rule: vi.fn(), keepPrivate: vi.fn((_number: string, _chat: string, _on: boolean) => kept), stop: vi.fn() };
  const older = { ask: vi.fn((_number: string, id: string) => (id === ID ? Promise.resolve("none" as const) : undefined)) };
  const rows: unknown[] = [];
  const routes = [createWhatsAppChatRoutes({ enabled: () => enabled, available: () => available, owner: () => owner, host: { person: () => (running ? { endQuiet, unsend, handTo } : undefined), inbox: () => (running ? inbox : undefined), older: () => (running ? older : undefined), settings: () => (running ? settings : undefined), file: async (number: string, chat: string, message: number) => (running ? file(number, chat, message) : "not_running") } satisfies Pick<WhatsAppHost, "person" | "inbox" | "older" | "settings" | "file">, record: (_auth, row) => void rows.push(row) })];
  const handled = Promise.withResolvers<void>();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!(await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody }))) json(res, 404, { passed: true });
    handled.resolve();
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  cleanup.push(() => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }));
  const at = (path: string) => `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
  const call = async (path = PATH, method = "POST", type = "application/json", body: unknown = {}) => {
    const response = await fetch(at(path), { method, ...(method === "GET" ? {} : { headers: { "content-type": type }, body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as Record<string, unknown>, cache: response.headers.get("cache-control") };
  };
  const getFile = (path = FILE_PATH, signal?: AbortSignal) => fetch(at(path), { signal });
  return { call, getFile, endQuiet, unsend, handTo, file, inbox, older, settings, rows, server, handled: handled.promise };
}

it("lets bots answer now in one chat", async () => {
  const { call, endQuiet } = await setup();
  expect(await call()).toMatchObject({ status: 200, body: { ok: true } });
  expect(endQuiet.mock.calls).toEqual([["n1", ID]]);
});

it("does not exist without the preview, and needs the admin scope", async () => {
  expect(requiredScope("POST", PATH)).toBe("admin");
  const off = await setup({ enabled: false }), member = await setup({ auth: MEMBER });
  expect(await off.call()).toMatchObject({ status: 404, body: { code: "not_available" } });
  expect((await member.call()).status).toBe(403);
  expect([off.endQuiet, member.endQuiet].flatMap((fn) => fn.mock.calls)).toEqual([]);
});

it("refuses another method, another content type, an address in place of an id and another path", async () => {
  const { call, endQuiet } = await setup();
  expect((await call(PATH, "GET")).status).toBe(405);
  expect((await call(PATH, "POST", "text/plain")).status).toBe(415);
  // A phone number is no name of a chat here, because a path can get into a log.
  for (const chat of [encodeURIComponent(CHAT), "%E0", "x"]) for (const act of ["/answer-now", "/hand-to", "/messages/12/unsend", ""]) expect((await call(`${LIST}/${chat}${act}`)).body).toEqual({ passed: true });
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
  const path = PATH.replace("answer-now", "messages/12/unsend");

  it("deletes one message for everyone, with the same guards", async () => {
    expect(requiredScope("POST", path)).toBe("admin");
    const { call, unsend, endQuiet } = await setup();
    expect(await call(path)).toMatchObject({ status: 200, body: { ok: true } });
    expect(unsend.mock.calls).toEqual([["n1", ID, 12]]);
    expect(endQuiet).not.toHaveBeenCalled();
    expect((await call(path, "GET")).status).toBe(405);
    expect((await call(path, "POST", "text/plain")).status).toBe(415);
    expect((await call(path.replace("12", "3EB0AB"))).body).toEqual({ passed: true });
    const off = await setup({ enabled: false }), member = await setup({ auth: MEMBER });
    expect((await off.call(path)).status).toBe(404);
    expect((await member.call(path)).status).toBe(403);
    expect([unsend, off.unsend, member.unsend].map((fn) => fn.mock.calls.length)).toEqual([1, 0, 0]);
  });

  it.each([["no_message", 404], ["too_late", 409], ["failed", 502], ["unsure", 504], ["not_running", 409]] as const)("says why not: %s", async (unsent, status) => {
    expect(await (await setup({ unsent })).call(path)).toMatchObject({ status, body: { code: unsent } });
  });
});

describe("hand to", () => {
  const path = PATH.replace("answer-now", "hand-to");

  it("gives the chat to a bot or a department", async () => {
    const { call, handTo } = await setup();
    for (const to of [{ kind: "bot", id: "b2" }, { kind: "department", id: "Sales" }]) expect(await call(path, "POST", undefined, to)).toMatchObject({ status: 200, body: { ok: true }, cache: "no-store" });
    expect(handTo.mock.calls).toEqual([["n1", ID, { kind: "bot", id: "b2" }], ["n1", ID, { kind: "department", id: "Sales" }]]);
    for (const body of [{}, { id: "b2" }, { kind: "person", id: "b2" }, { kind: "bot", id: "" }, { kind: "bot", id: "x".repeat(201) }, { kind: "bot", id: "b2", force: true }]) expect((await call(path, "POST", undefined, body)).status).toBe(400);
    expect((await call(path, "GET")).status).toBe(405);
    expect((await call(path, "POST", "text/plain", { kind: "bot", id: "b2" })).status).toBe(415);
    expect(handTo).toHaveBeenCalledTimes(2);
  });

  it.each([["no_chat", 404], ["cannot", 409]] as const)("says why not: %s", async (handed, status) => {
    expect(await (await setup({ handed })).call(path, "POST", undefined, { kind: "bot", id: "b2" })).toMatchObject({ status, body: { code: handed } });
  });
});

it("says when there is no such chat and when WhatsApp is not running", async () => {
  expect(await (await setup({ result: "no_chat" })).call()).toMatchObject({ status: 404, body: { code: "no_chat" } });
  expect(await (await setup({ running: false })).call()).toMatchObject({ status: 409, body: { code: "not_running" } });
});

describe("who may read the chats", () => {
  it.each([
    ["without the preview", { enabled: false }, 404, "not_available"],
    ["without the admin scope", { auth: MEMBER }, 403, "forbidden"],
    ["on a server of several people", { available: false }, 403, "not_available_here"],
    ["as an admin who is not the owner", { owner: false }, 403, "forbidden"],
  ] as const)("refuses every request %s", async (_name, options, status, code) => {
    const { call, inbox, endQuiet, unsend, handTo, file } = await setup(options as Parameters<typeof setup>[0]);
    for (const [method, path] of REQUESTS) expect(await call(path, method, undefined, { seen: 1 }), `${method} ${path}`).toMatchObject({ status, body: { code }, cache: "no-store" });
    for (const fn of [inbox.list, inbox.read, inbox.see, endQuiet, unsend, handTo, file]) expect(fn).not.toHaveBeenCalled();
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
    for (const [method, path] of REQUESTS) expect(await call(path, method, undefined, path.endsWith("/private") ? { on: true } : path.endsWith("/hand-to") ? { kind: "bot", id: "b2" } : { seen: 1 }), path).toMatchObject({ status: 409, body: { code: "not_running" } });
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

describe("opening a file of a message", () => {
  function cachedFile(bytes: Buffer) {
    const dir = mkdtempSync(join(tmpdir(), "seira-wa-file-route-"));
    cleanup.push(async () => { rmSync(dir, { recursive: true, force: true }); });
    const path = join(dir, "blob");
    writeFileSync(path, bytes);
    return path;
  }

  it("does not start streaming when the client left while waiting for the phone", async () => {
    const path = cachedFile(Buffer.from("picture"));
    const closed = Promise.withResolvers<void>();
    const { getFile, server, handled } = await setup({ file: async () => {
      await closed.promise;
      return { ok: true, path, mime: "image/png", name: null };
    } });
    const stop = new AbortController();
    const piped = vi.fn((stream: Readable) => stream.destroy());
    server.once("request", (_req, res) => {
      res.once("pipe", piped);
      res.once("close", closed.resolve);
      stop.abort();
    });
    await expect(getFile(FILE_PATH, stop.signal)).rejects.toMatchObject({ name: "AbortError" });
    await handled;
    expect(piped).not.toHaveBeenCalled();
  });

  it.each([
    ["image/jpeg", "image/jpeg", "file.jpg"],
    ["video/mp4", "video/mp4", "file.mp4"],
    ["audio/ogg; codecs=opus", "audio/ogg", "file.ogg"],
  ])("gives an unnamed %s download its type and extension", async (mime, type, name) => {
    const path = cachedFile(Buffer.from("media"));
    const { getFile } = await setup({ file: async () => ({ ok: true, path, mime, name: null }) });
    const response = await getFile();
    expect(await response.text()).toBe("media");
    expect(response.headers.get("content-type")).toBe(type);
    expect(response.headers.get("content-disposition")).toBe(`attachment; filename="${name}"; filename*=UTF-8''${name}`);
  });

  it("streams the bytes as an attachment that a browser does not run", async () => {
    const bytes = Buffer.from("<script>alert('x')</script>");
    const path = cachedFile(bytes);
    const { getFile, file } = await setup({ file: async () => ({ ok: true, path, mime: "text/html", name: "../report.html" }) });
    const response = await getFile();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-disposition")).toBe(`attachment; filename="report.html"; filename*=UTF-8''report.html`);
    expect(response.headers.get("content-length")).toBe(String(bytes.length));
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    expect(file.mock.calls).toEqual([["n1", ID, 12]]);
  });

  it("keeps a safe type and makes an attachment name out of a path", () => {
    expect(safeWhatsAppFileType("image/jpeg")).toBe("image/jpeg");
    expect(safeWhatsAppFileType(" IMAGE/PNG ")).toBe("image/png");
    expect(safeWhatsAppFileType("application/pdf")).toBe("application/pdf");
    for (const type of ["text/html", "application/xhtml+xml", "image/svg+xml", "text/xml", "application/xml", "text/css", "text/javascript", "application/javascript", "text/ecmascript", "application/wasm", "application/x-javascript", "text/jscript", "text/unknown", "constructor", "image/png\r\nX: y", ""]) {
      expect(safeWhatsAppFileType(type), JSON.stringify(type)).toBe("application/octet-stream");
    }
    expect(whatsAppFileDisposition("../folder/photo.jpg")).toBe(`attachment; filename="photo.jpg"; filename*=UTF-8''photo.jpg`);
    expect(whatsAppFileDisposition("a \"b\"\r\nc.txt")).toBe(`attachment; filename="a _b_c.txt"; filename*=UTF-8''a%20%22b%22c.txt`);
    expect(whatsAppFileDisposition("C:\\Temp\\résumé.pdf")).toBe(`attachment; filename="r_sum_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf`);
    expect(whatsAppFileDisposition(null)).toBe(`attachment; filename="file"; filename*=UTF-8''file`);
  });

  it("strips bidi controls and makes a lone surrogate well formed", () => {
    expect(whatsAppFileDisposition("photo\u202Egpj.exe")).toBe(`attachment; filename="photogpj.exe"; filename*=UTF-8''photogpj.exe`);
    expect(whatsAppFileDisposition("a\u202Ab\u2066c\u200Ed\u200Fe\u061Cf.txt")).toBe(`attachment; filename="abcdef.txt"; filename*=UTF-8''abcdef.txt`);
    expect(whatsAppFileDisposition("bad\uD800name.txt")).toBe(`attachment; filename="bad_name.txt"; filename*=UTF-8''bad%EF%BF%BDname.txt`);
    expect(() => whatsAppFileDisposition("\uDC00")).not.toThrow();
  });

  it.each([
    ["not_running", "not_running", 409, "not_running"],
    ["no_number", "no_number", 404, "no_number"],
    ["no_chat", "no_chat", 404, "no_chat"],
    ["not_found", { ok: false, error: "not_found" }, 404, "not_found"],
    ["no_media", { ok: false, error: "no_media" }, 404, "not_found"],
    ["not_connected", { ok: false, error: "not_connected" }, 409, "not_connected"],
    ["not_linked", { ok: false, error: "not_linked" }, 409, "not_connected"],
    ["closed", { ok: false, error: "closed" }, 409, "not_running"],
    ["shutting_down", { ok: false, error: "shutting_down" }, 409, "not_running"],
    ["child_exited", { ok: false, error: "child_exited" }, 409, "not_running"],
    ["unavailable", { ok: false, error: "unavailable" }, 409, "not_running"],
    ["removed", { ok: false, error: "removed" }, 409, "not_running"],
    ["unknown_number", { ok: false, error: "unknown_number" }, 409, "not_running"],
    ["too_large", { ok: false, error: "too_large" }, 413, "too_large"],
    ["timeout", { ok: false, error: "timeout" }, 504, "timeout"],
    ["cleared", { ok: false, error: "cleared" }, 409, "cleared"],
    ["failed", { ok: false, error: "failed" }, 502, "failed"],
    ["wrong_hash", { ok: false, error: "wrong_hash" }, 502, "failed"],
    ["invalid", { ok: false, error: "invalid" }, 502, "failed"],
  ] satisfies [string, WhatsAppFileResult, number, string][])("says why a file did not open: %s", async (_name, result, status, code) => {
    const { call } = await setup({ file: async () => result });
    expect(await call(FILE_PATH, "GET")).toMatchObject({ status, body: { code }, cache: "no-store" });
  });

  it("says when a file cannot be found, fails, has the wrong method or an invalid path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seira-wa-file-missing-"));
    cleanup.push(async () => { rmSync(dir, { recursive: true, force: true }); });
    for (const path of [join(dir, "gone"), dir]) {
      const { call } = await setup({ file: async () => ({ ok: true, path, mime: "image/png", name: "x.png" }) });
      expect(await call(FILE_PATH, "GET")).toMatchObject({ status: 404, body: { code: "not_found" }, cache: "no-store" });
    }
    const thrown = await setup({ file: async () => { throw new Error("secret path /tmp/x"); } });
    const failed = await thrown.call(FILE_PATH, "GET");
    expect(failed).toMatchObject({ status: 502, body: { code: "failed" }, cache: "no-store" });
    expect(JSON.stringify(failed.body)).not.toContain("/tmp/x");
    const { call, file } = await setup({ file: async () => ({ ok: true, path: join(dir, "none"), mime: "image/png", name: "x.png" }) });
    expect((await call(FILE_PATH, "POST")).status).toBe(405);
    expect((await call(FILE_PATH.replace("12", "3EB0AB"), "GET")).body).toEqual({ passed: true });
    expect((await call(`${LIST}/${ID}/messages/12/other`, "GET")).body).toEqual({ passed: true });
    expect(file).not.toHaveBeenCalled();
  });
});

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import type { UnsendResult } from "../whatsapp/host.ts";
import { dispatchRoutes } from "./table.ts";
import { createWhatsAppChatRoutes } from "./whatsapp-chats.ts";

const ADMIN: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const MEMBER = { kind: "session", via: "cookie", scopes: ["client"], session: { scopes: ["client"] } } as never as RequestAuth;
const CHAT = "1555010001@s.whatsapp.net";
const PATH = `/api/whatsapp/numbers/n1/chats/${encodeURIComponent(CHAT)}/answer-now`;

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const run of cleanup.splice(0)) await run(); });

async function setup({ enabled = true, auth = ADMIN, result = "ended" as "ended" | "no_chat" | "not_running", unsent = "unsent" as UnsendResult } = {}) {
  const endQuiet = vi.fn((_number: string, _chat: string) => result);
  const unsend = vi.fn(async (_number: string, _chat: string, _message: string) => unsent);
  const routes = [createWhatsAppChatRoutes({ enabled: () => enabled, host: { endQuiet, unsend } })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!(await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody }))) json(res, 404, { passed: true });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  cleanup.push(() => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }));
  const call = async (path = PATH, method = "POST", type = "application/json") => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method, ...(method === "GET" ? {} : { headers: { "content-type": type }, body: "{}" }) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return { call, endQuiet, unsend };
}

it("lets bots answer now in one chat", async () => {
  const { call, endQuiet } = await setup();
  expect(await call()).toEqual({ status: 200, body: { ok: true } });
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

describe("unsend", () => {
  const path = PATH.replace("answer-now", "messages/3EB0AB/unsend");

  it("deletes one message for everyone, with the same guards", async () => {
    expect(requiredScope("POST", path)).toBe("admin");
    const { call, unsend, endQuiet } = await setup();
    expect(await call(path)).toEqual({ status: 200, body: { ok: true } });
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

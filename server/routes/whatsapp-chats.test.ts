import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { dispatchRoutes } from "./table.ts";
import { createWhatsAppChatRoutes } from "./whatsapp-chats.ts";

const ADMIN: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const MEMBER = { kind: "session", via: "cookie", scopes: ["client"], session: { scopes: ["client"] } } as never as RequestAuth;
const CHAT = "1555010001@s.whatsapp.net";
const PATH = `/api/whatsapp/numbers/n1/chats/${encodeURIComponent(CHAT)}/answer-now`;

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const run of cleanup.splice(0)) await run(); });

async function setup({ enabled = true, auth = ADMIN, result = "ended" as "ended" | "no_chat" | "not_running" } = {}) {
  const endQuiet = vi.fn((_number: string, _chat: string) => result);
  const routes = [createWhatsAppChatRoutes({ enabled: () => enabled, host: { endQuiet } })];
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
  return { call, endQuiet };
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

it("says when there is no such chat and when WhatsApp is not running", async () => {
  expect(await (await setup({ result: "no_chat" })).call()).toMatchObject({ status: 404, body: { code: "no_chat" } });
  expect(await (await setup({ result: "not_running" })).call()).toMatchObject({ status: 409, body: { code: "not_running" } });
});

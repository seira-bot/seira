import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { dispatchRoutes } from "./table.ts";
import { createWhatsAppImportRoutes } from "./whatsapp-imports.ts";

const ADMIN: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const MEMBER = { kind: "session", via: "cookie", scopes: ["client"], session: { id: "m", scopes: ["client"] } } as never as RequestAuth;
const RUNNING = { number: "n1", state: "running" as const, messages: 12, chats: 3 };
const REQUESTS = [["GET", "/api/whatsapp/imports"], ["DELETE", "/api/whatsapp/numbers/n1/import"]] as const;

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const run of cleanup.splice(0)) await run(); });

type Options = { enabled?: boolean; available?: boolean; owner?: boolean; auth?: RequestAuth; running?: boolean };

async function setup({ enabled = true, available = true, owner = true, auth = ADMIN, running = true }: Options = {}) {
  const imports = { list: vi.fn(() => [RUNNING]), close: vi.fn((number: string) => number === "n1") };
  const routes = [createWhatsAppImportRoutes({ enabled: () => enabled, available: () => available, owner: () => owner, host: { imports: () => (running ? imports : undefined) } })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!(await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody }))) json(res, 404, { passed: true });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  cleanup.push(() => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }));
  const call = async (method: string, path: string) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method });
    return { status: response.status, body: await response.json() as unknown, cache: response.headers.get("cache-control") };
  };
  return { call, imports };
}

describe("who may see an import", () => {
  it.each([
    ["without the preview", { enabled: false }, 404, "not_available"],
    ["without the admin scope", { auth: MEMBER }, 403, "forbidden"],
    ["on a server of several people", { available: false }, 403, "not_available_here"],
    ["as an admin who is not the owner", { owner: false }, 403, "forbidden"],
  ] satisfies [string, Options, number, string][])("refuses every request %s", async (_name, options, status, code) => {
    const { call, imports } = await setup(options);
    for (const [method, path] of REQUESTS) expect(await call(method, path), `${method} ${path}`).toMatchObject({ status, body: { code }, cache: "no-store" });
    expect(imports.list).not.toHaveBeenCalled();
    expect(imports.close).not.toHaveBeenCalled();
  });

  it("needs the admin scope before the request gets here", () => {
    for (const [method, path] of REQUESTS) expect(requiredScope(method, path), path).toBe("admin");
  });
});

it("answers with counts only, and closes the card of one number", async () => {
  const { call, imports } = await setup();
  expect(await call("GET", "/api/whatsapp/imports")).toEqual({ status: 200, body: { imports: [RUNNING] }, cache: "no-store" });
  expect(await call("DELETE", "/api/whatsapp/numbers/n1/import")).toMatchObject({ status: 200, body: { ok: true } });
  expect(await call("DELETE", "/api/whatsapp/numbers/n2/import")).toMatchObject({ status: 404, body: { code: "no_import" } });
  expect(imports.close.mock.calls).toEqual([["n1"], ["n2"]]);
});

it("has no import while WhatsApp does not run", async () => {
  const { call } = await setup({ running: false });
  expect(await call("GET", "/api/whatsapp/imports")).toMatchObject({ status: 200, body: { imports: [] } });
  expect(await call("DELETE", "/api/whatsapp/numbers/n1/import")).toMatchObject({ status: 409, body: { code: "not_running" } });
});

it("takes no other method and leaves other paths alone", async () => {
  const { call } = await setup();
  expect(await call("POST", "/api/whatsapp/imports")).toMatchObject({ status: 405 });
  expect(await call("GET", "/api/whatsapp/numbers/n1/import")).toMatchObject({ status: 405 });
  expect(await call("GET", "/api/whatsapp/numbers/n1/other")).toMatchObject({ status: 404, body: { passed: true } });
});

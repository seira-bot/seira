import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AdminActionRow } from "../admin-activity.ts";
import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import type { WhatsAppLinks } from "../whatsapp/links.ts";
import { dispatchRoutes } from "./table.ts";
import { createWhatsAppLinkRoutes } from "./whatsapp-links.ts";

const ADMIN: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const MEMBER = { kind: "session", via: "cookie", scopes: ["client"], session: { id: "m", scopes: ["client"] } } as never as RequestAuth;
const LINKS = "/api/whatsapp/links";
const SETUP = "/api/whatsapp/numbers/n1/setup";
const CODE = "K7QD-2PXM";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const run of cleanup.splice(0)) await run(); });

type Options = { enabled?: boolean; available?: boolean; owner?: boolean; auth?: RequestAuth; running?: boolean; links?: Partial<WhatsAppLinks> };

async function setup({ enabled = true, available = true, owner = true, auth = ADMIN, running = true, links: over = {} }: Options = {}) {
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
  const rows: Omit<AdminActionRow, "at" | "actor">[] = [];
  const routes = [createWhatsAppLinkRoutes({
    enabled: () => enabled, available: () => available, owner: () => owner, person: () => "ada",
    host: { links: () => (running ? (links as unknown as WhatsAppLinks) : undefined) }, record: (_auth, row) => void rows.push(row),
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
  const touched = () => [links.start, links.read, links.cancel, links.setUp].flatMap((fn): unknown[] => vi.mocked<(...args: never[]) => unknown>(fn).mock.calls);
  return { call, links, rows, touched };
}

/** Every request of these routes, each one valid. */
const REQUESTS = [
  ["POST", LINKS, { method: "qr" }],
  ["GET", `${LINKS}/L1`, undefined],
  ["DELETE", `${LINKS}/L1`, {}],
  ["PUT", SETUP, { holder: null }],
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
  for (const body of [{}, { method: "sms" }, { method: "code" }, { method: "qr", number: "n1" }]) expect((await call("POST", LINKS, body)).status, JSON.stringify(body)).toBe(400);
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

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import type { WhatsAppHost } from "../whatsapp/host.ts";
import { dispatchRoutes } from "./table.ts";
import { createWhatsAppActivityRoutes } from "./whatsapp-activity.ts";

const ADMIN: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const MEMBER = { kind: "session", via: "cookie", scopes: ["client"], session: { id: "m", scopes: ["client"] } } as never as RequestAuth;
const PATH = "/api/whatsapp/numbers/n1/activity";
const LINES = [{ at: 2, event: "handoff" as const, bot: "b1", to: "b2" }, { at: 1, event: "sent" as const, bot: "b1" }];

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const run of cleanup.splice(0)) await run(); });

type Options = { enabled?: boolean; available?: boolean; owner?: boolean; auth?: RequestAuth; result?: ReturnType<WhatsAppHost["activity"]> };

async function setup({ enabled = true, available = true, owner = true, auth = ADMIN, result = LINES }: Options = {}) {
  const activity = vi.fn((_number: string) => result);
  const routes = [createWhatsAppActivityRoutes({ enabled: () => enabled, available: () => available, owner: () => owner, host: { activity } })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!(await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody }))) json(res, 404, { passed: true });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  cleanup.push(() => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }));
  const call = async (method = "GET", path = PATH) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method });
    return { status: response.status, body: await response.json() as unknown, cache: response.headers.get("cache-control") };
  };
  return { call, activity };
}

describe("who may see the activity of a number", () => {
  it.each([
    ["without the preview", { enabled: false }, 404, "not_available"],
    ["without the admin scope", { auth: MEMBER }, 403, "forbidden"],
    ["on a server of several people", { available: false }, 403, "not_available_here"],
    ["as an admin who is not the owner", { owner: false }, 403, "forbidden"],
  ] satisfies [string, Options, number, string][])("refuses the request %s", async (_name, options, status, code) => {
    const { call, activity } = await setup(options);
    const answer = await call();
    expect(answer).toMatchObject({ status, body: { code }, cache: "no-store" });
    expect(answer.body).not.toHaveProperty("lines");
    expect(activity).not.toHaveBeenCalled();
  });

  it("needs the admin scope before the request gets here", () => {
    expect(requiredScope("GET", PATH)).toBe("admin");
  });
});

it("gives the lines of one number, and no answer is cached", async () => {
  const { call, activity } = await setup();
  expect(await call()).toEqual({ status: 200, body: { lines: LINES }, cache: "no-store" });
  expect(activity.mock.calls).toEqual([["n1"]]);
});

it("only reads, and leaves every other path alone", async () => {
  const { call, activity } = await setup();
  for (const method of ["POST", "DELETE"]) expect(await call(method), method).toMatchObject({ status: 405, body: { code: "bad_method" } });
  for (const path of [`${PATH}/x`, "/api/whatsapp/numbers/n%201/activity"]) expect((await call("GET", path)).body, path).toEqual({ passed: true });
  expect(activity).not.toHaveBeenCalled();
});

it.each([["no_number", 404], ["not_running", 409]] as const)("says why there is no list: %s", async (result, status) => {
  expect(await (await setup({ result })).call()).toMatchObject({ status, body: { code: result } });
});

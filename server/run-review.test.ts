import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requiredScope, type RequestAuth } from "./request-auth.ts";
import { createUsageRoutes, type UsageRouteDeps } from "./routes/usage.ts";
import type { RouteContext } from "./routes/table.ts";
import { PublicError } from "./public-error.ts";
import { createRunReview } from "./run-review.ts";

let dir = "";
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });
const fresh = () => { dir = mkdtempSync(join(tmpdir(), "seira-run-review-")); return join(dir, "run-review.json"); };

describe("run review settings", () => {
  it("are off with the run's own bot writing until the owner changes them, and keep the change on disk", () => {
    const file = fresh();
    expect(createRunReview({ file }).view()).toEqual({ on: false, writer: null, causes: false });
    expect(createRunReview({ file }).set({ on: true })).toEqual({ on: true, writer: null, causes: false });
    expect(createRunReview({ file }).set({ writer: "scout" })).toEqual({ on: true, writer: "scout", causes: false });
    expect(createRunReview({ file }).view()).toEqual({ on: true, writer: "scout", causes: false });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    writeFileSync(file, "{ not json");
    expect(createRunReview({ file }).view()).toEqual({ on: false, writer: null, causes: false });
    writeFileSync(file, JSON.stringify({ on: "yes", writer: 7 }));
    expect(createRunReview({ file }).view()).toEqual({ on: false, writer: null, causes: false });
  });
});

describe("the run review routes", () => {
  const owner = { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth;
  const admin = { kind: "session", scopes: ["admin"] } as unknown as RequestAuth;
  const bots = new Map([["scout", true], ["pepper", true], ["ghost", false]]);

  function setup(causes: UsageRouteDeps["causes"] = undefined) {
    const file = fresh();
    const deps = {
      dataDir: dir, isOwner: (auth: RequestAuth) => auth === owner, review: createRunReview({ file }), reviewer: (id: string) => bots.get(id) === true,
      ...(causes ? { causes } : {}),
    } as unknown as UsageRouteDeps;
    const route = createUsageRoutes(deps);
    const call = async (method: string, auth: RequestAuth, body: unknown = {}) => {
      const sent: { status?: number; body?: any } = {};
      await route({
        req: {} as IncomingMessage, res: { setHeader: () => {} } as unknown as ServerResponse, url: new URL("/api/usage/review", "http://127.0.0.1"),
        path: "/api/usage/review", method, auth, readBody: (async () => body) as RouteContext["readBody"],
        json: ((_res: ServerResponse, status: number, out: unknown) => { sent.status = status; sent.body = out; }) as RouteContext["json"],
      });
      return sent;
    };
    return { file, call };
  }

  it("answer only the owner, and need the admin scope before that", async () => {
    const { call } = setup();
    expect(requiredScope("GET", "/api/usage/review")).toBe("admin");
    expect(requiredScope("PUT", "/api/usage/review")).toBe("admin");
    expect(await call("GET", admin)).toMatchObject({ status: 403 });
    expect(await call("PUT", admin, { on: true })).toMatchObject({ status: 403 });
    expect(await call("GET", owner)).toEqual({ status: 200, body: { on: false, writer: null, causes: false } });
  });

  it("turn reviews on and pick a writer that can write them", async () => {
    const { file, call } = setup();
    expect(await call("PUT", owner, { on: true })).toEqual({ status: 200, body: { on: true, writer: null, causes: false } });
    expect(await call("PUT", owner, { writer: "pepper" })).toEqual({ status: 200, body: { on: true, writer: "pepper", causes: false } });
    expect(await call("PUT", owner, { writer: "ghost" }), "a hidden bot").toMatchObject({ status: 400 });
    expect(await call("PUT", owner, { writer: "nobody" })).toMatchObject({ status: 400 });
    expect(await call("PUT", owner, { on: "yes" })).toMatchObject({ status: 400 });
    expect(await call("PUT", owner, [true])).toMatchObject({ status: 400 });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ on: true, writer: "pepper", causes: false });
    bots.set("pepper", false);
    expect(await call("GET", owner), "a writer that is gone reads as the run's own bot").toEqual({ status: 200, body: { on: true, writer: null, causes: false } });
    bots.set("pepper", true);
    expect(await call("PUT", owner, { writer: null, on: false })).toEqual({ status: 200, body: { on: false, writer: null, causes: false } });
  });

  it("turn causes on and off through the built-in workflow, and refuse them without one", async () => {
    const builtIn = { enable: vi.fn(() => "w-review"), disable: vi.fn(), causeOf: vi.fn(() => null) };
    const { file, call } = setup(() => builtIn);
    expect(await call("PUT", owner, { on: true, causes: true })).toEqual({ status: 200, body: { on: true, writer: null, causes: true } });
    expect(builtIn.enable).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ on: true, writer: null, causes: true });
    expect(await call("PUT", owner, { causes: "yes" })).toMatchObject({ status: 400 });
    expect(await call("PUT", owner, { causes: false })).toEqual({ status: 200, body: { on: true, writer: null, causes: false } });
    expect(builtIn.disable).toHaveBeenCalledOnce();
    builtIn.enable.mockImplementationOnce(() => { throw new PublicError("Workflows are unavailable.", 503); });
    expect(await call("PUT", owner, { causes: true })).toEqual({ status: 503, body: { error: "Workflows are unavailable." } });
    expect(await call("GET", owner), "a failed switch keeps causes off").toMatchObject({ body: { causes: false } });
  });

  it("refuse causes on a server without workflows", async () => {
    expect(await setup().call("PUT", owner, { causes: true })).toMatchObject({ status: 503 });
  });
});

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { adminActivityFileFor } from "./admin-activity.ts";
import { json, readBody } from "./harness/http.ts";
import { RESTARTS_ON_ASK_ENV, STABLE_RUN_MS } from "./restart.ts";
import { requiredScope, type RequestAuth } from "./request-auth.ts";
import { createServerRestartRoutes } from "./routes/server-restart.ts";
import { dispatchRoutes } from "./routes/table.ts";
import { createServerRestarter, serverRestartStatus } from "./server-restart.ts";
import { serverCommand } from "./server-launcher.ts";

const START = 1_000_000;
const base = { offered: true, startedAt: START, now: START + STABLE_RUN_MS, restarting: false, moving: false, updating: false };

describe("serverRestartStatus", () => {
  it("offers nothing and no wait when the server is not offered", () => {
    expect(serverRestartStatus({ ...base, offered: false, moving: true })).toEqual({ offered: false, startedAt: START });
  });
  it("has no wait on a stable server", () => {
    expect(serverRestartStatus(base)).toEqual({ offered: true, startedAt: START });
  });
  it("says too-soon with a retry time before a minute", () => {
    expect(serverRestartStatus({ ...base, now: START + STABLE_RUN_MS - 1 })).toEqual({ offered: true, startedAt: START, wait: "too-soon", retryAt: START + STABLE_RUN_MS });
  });
  it("orders the waits: restarting, moving, updating, too-soon", () => {
    const all = { ...base, now: START, restarting: true, moving: true, updating: true };
    expect(serverRestartStatus(all).wait).toBe("restarting");
    expect(serverRestartStatus({ ...all, restarting: false }).wait).toBe("moving");
    expect(serverRestartStatus({ ...all, restarting: false, moving: false }).wait).toBe("updating");
    expect(serverRestartStatus({ ...all, restarting: false, moving: false, updating: false }).wait).toBe("too-soon");
  });
});

describe("createServerRestarter", () => {
  let dataDir: string;
  beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "seira-restart-")); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true }); });

  const make = (extra: Partial<Parameters<typeof createServerRestarter>[0]> = {}) => {
    const restart = vi.fn();
    const restarter = createServerRestarter({
      desktopManaged: false, managed: false, launcher: true, dataDir, moving: () => false, updating: () => false, restart,
      startedAt: START, now: () => START + STABLE_RUN_MS, ...extra,
    });
    return { restart, restarter };
  };
  const actor = { kind: "cli" } as const;

  it.each([
    { launcher: false }, { desktopManaged: true }, { managed: true },
  ])("is not offered with %j and answers 409", async (extra) => {
    const { restarter, restart } = make(extra);
    expect((await restarter.status()).offered).toBe(false);
    const done = await restarter.request(actor);
    expect(done.status).toBe(409);
    expect(done.body).toMatchObject({ code: "unavailable" });
    vi.runAllTimers();
    expect(restart).not.toHaveBeenCalled();
  });

  it("answers 429 too-soon", async () => {
    const { restarter } = make({ now: () => START + 1000 });
    const done = await restarter.request(actor);
    expect(done.status).toBe(429);
    expect(done.body).toMatchObject({ code: "too-soon", status: { retryAt: START + STABLE_RUN_MS } });
  });

  it("answers 409 while moving or updating, and counts a failing updating() as false", async () => {
    expect((await make({ moving: () => true }).restarter.request(actor)).body).toMatchObject({ code: "moving" });
    expect((await make({ updating: async () => true }).restarter.request(actor)).body).toMatchObject({ code: "updating" });
    const { restarter } = make({ updating: async () => { throw new Error("x"); } });
    expect((await restarter.request(actor)).status).toBe(202);
  });

  it("restarts once after the delay, answers 202, and refuses a second ask", async () => {
    const { restarter, restart } = make();
    const [first, second] = await Promise.all([restarter.request(actor), restarter.request(actor)]);
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ status: { wait: "restarting" } });
    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({ code: "restarting" });
    expect(restart).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(restart).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it("writes the admin action", async () => {
    const { restarter } = make();
    await restarter.request(actor);
    await vi.waitFor(() => {
      const rows = readFileSync(adminActivityFileFor(dataDir, new Date()), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ action: "restart.server", category: "config", target: { kind: "server" }, actor });
    });
  });
});

describe("restart route", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  });
  async function serve(auth: RequestAuth, calls: string[]): Promise<string> {
    const routes = [createServerRestartRoutes({
      restarter: {
        status: async () => { calls.push("status"); return { offered: true, startedAt: 1 }; },
        request: async () => { calls.push("request"); return { status: 202, body: { ok: true } }; },
      },
      actor: () => ({ kind: "cli" }),
    })];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
      if (!handled) json(res, 404, {});
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("serves an admin session and refuses loopback", async () => {
    const calls: string[] = [];
    const admin = { kind: "session", session: {}, via: "cookie", scopes: ["admin", "client"] } as unknown as RequestAuth;
    const url = await serve(admin, calls);
    expect((await fetch(`${url}/api/server/restart`)).status).toBe(200);
    expect((await fetch(`${url}/api/server/restart`, { method: "POST" })).status).toBe(202);
    expect((await fetch(`${url}/api/server/restart`, { method: "DELETE" })).status).toBe(404);
    expect(calls).toEqual(["status", "request"]);
    const loopback = await serve({ kind: "loopback", scopes: ["admin"] }, calls);
    const refused = await fetch(`${loopback}/api/server/restart`, { method: "POST" });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "admin_only" });
    expect(calls).toEqual(["status", "request"]);
  });

  it("needs the admin scope", () => {
    expect(requiredScope("GET", "/api/server/restart")).toBe("admin");
    expect(requiredScope("POST", "/api/server/restart")).toBe("admin");
  });
});

describe("launcher marker", () => {
  it("serverCommand tells the server that exit 75 starts it again", () => {
    expect(serverCommand("/x", {}, { exists: () => false, box: { cgroupLimit: null } as never }).env[RESTARTS_ON_ASK_ENV]).toBe("1");
    expect(serverCommand("/x", {}, { exists: () => true, box: { cgroupLimit: null } as never }).env[RESTARTS_ON_ASK_ENV]).toBe("1");
  });
});

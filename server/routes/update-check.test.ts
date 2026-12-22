import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ERROR_REF_FORMAT } from "../../shared/error-ref.ts";
import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import type { ServerUpdater } from "../server-update.ts";
import type { UpdateCheck } from "../update-check.ts";
import { dispatchRoutes } from "./table.ts";
import { createUpdateCheckRoutes, updateRouteDeps } from "./update-check.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serve(check: () => Promise<UpdateCheck>, updater?: ServerUpdater, auth: RequestAuth = { kind: "loopback", scopes: ["admin"] }): Promise<string> {
  const routes = [createUpdateCheckRoutes({ check, ...(updater ? { server: updater, actor: () => ({ kind: "loopback" as const }) } : {}) })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, {
      req, res, url, path: url.pathname, method: req.method ?? "GET",
      auth, json, readBody,
    });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("update check route", () => {
  it("is open to chat-only sessions: it only reads a version", () => {
    expect(requiredScope("GET", "/api/updates/check")).toBe("client");
  });

  it("answers with the check, and leaves other requests to the next handler", async () => {
    const result: UpdateCheck = { current: "0.1.92", install: "docker", latest: "0.1.93", available: true };
    const base = await serve(async () => result);
    const response = await fetch(`${base}/api/updates/check`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
    expect((await fetch(`${base}/api/updates/check`, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${base}/api/updates`)).status).toBe(404);
  });

  it("reports a failed lookup as a 502 without the internal text, and logs the full error", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const base = await serve(async () => { throw new Error("connect ECONNREFUSED 10.1.2.3:443 at /srv/seira/update.ts"); });
      const response = await fetch(`${base}/api/updates/check`);
      expect(response.status).toBe(502);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({ error: "Could not check for updates: the update service could not be reached.", errorRef: expect.stringMatching(ERROR_REF_FORMAT) });
      expect(text).not.toContain("ECONNREFUSED");
      expect(text).not.toContain("10.1.2.3");
      expect(text).not.toContain("/srv/seira");
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("ECONNREFUSED 10.1.2.3:443"));
    } finally { logged.mockRestore(); }
  });

  it("hands the Update server button only an admin's session; loopback and other methods are refused", async () => {
    const asked: string[] = [];
    const server: ServerUpdater = {
      status: async () => { asked.push("status"); return { mode: "button", current: "0.1.150", available: true, activeTurns: 0 }; },
      request: async () => { asked.push("request"); return { status: 202, body: { ok: true } }; },
      updating: async () => false,
      handoff: () => false,
      holding: () => null,
    };
    const check = async (): Promise<UpdateCheck> => ({ current: "0.1.150", install: "docker", available: true });
    const admin = { kind: "session", session: {}, via: "cookie", scopes: ["admin", "client"] } as unknown as RequestAuth;
    const base = await serve(check, server, admin);
    expect((await fetch(`${base}/api/updates/server`)).status).toBe(200);
    expect((await fetch(`${base}/api/updates/server`, { method: "POST", body: '{"version":"0.0.1","image":"evil"}' })).status).toBe(202);
    expect((await fetch(`${base}/api/updates/server`, { method: "DELETE" })).status).toBe(404);
    expect(asked).toEqual(["status", "request"]);
    const loopback = await serve(check, server);
    const refused = await fetch(`${loopback}/api/updates/server`, { method: "POST" });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "admin_only" });
    const member = await serve(check, server, { ...admin, scopes: ["client"] });
    for (const url of [loopback, member]) {
      expect((await fetch(`${url}/api/updates/server`)).status).toBe(403);
      expect((await fetch(`${url}/api/updates/server`, { method: "POST", body: JSON.stringify({ cleanup: "a".repeat(32) }) })).status).toBe(403);
    }
    expect(asked).toEqual(["status", "request"]);
  });

  it("passes the id and interrupt to the updater, and refuses a bad body", async () => {
    const bodies: unknown[] = [];
    const server: ServerUpdater = {
      status: async () => ({ mode: "button", current: "0.1.150", available: true, activeTurns: 0 }),
      request: async (_actor, body) => { bodies.push(body); return { status: 202, body: { ok: true } }; },
      updating: async () => false,
      handoff: () => false,
      holding: () => null,
    };
    const check = async (): Promise<UpdateCheck> => ({ current: "0.1.150", install: "docker", available: true });
    const admin = { kind: "session", session: {}, via: "cookie", scopes: ["admin", "client"] } as unknown as RequestAuth;
    const base = await serve(check, server, admin);
    const post = (body: unknown) => fetch(`${base}/api/updates/server`, { method: "POST", body: JSON.stringify(body) });
    expect((await post({ id: "req-0001", interrupt: true })).status).toBe(202);
    expect((await post({ id: "x" })).status).toBe(400);
    expect((await post({ id: "has space!!" })).status).toBe(400);
    expect((await post({ interrupt: "yes" })).status).toBe(400);
    const cleanup = "a".repeat(32);
    expect((await post({ cleanup, interrupt: true, volume: "anything" })).status).toBe(202);
    expect((await post({ cleanup, resolve: true })).status).toBe(400);
    expect((await post({ cleanup, id: "b".repeat(39) })).status).toBe(400);
    for (const invalid of ["", "volume", "A".repeat(32), cleanup + "\n", true, null]) {
      expect((await post({ cleanup: invalid })).status).toBe(400);
    }
    expect(bodies).toEqual([{ id: "req-0001", interrupt: true }, { cleanup, interrupt: true }]);
  });
});

describe("a turn that an update refuses", () => {
  it("tells the admins once when the update has held turns for a long time", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "seira-update-held-"));
    vi.stubEnv("SEIRA_SERVER_UPDATE_DIR", join(dataDir, "host"));
    try {
      const tellHeld = vi.fn();
      const at = Date.now() - 60 * 60_000;
      writeFileSync(join(dataDir, "server-update.json"), JSON.stringify({ at, baseline: 0, from: "0.1.150", id: "req-0001", takenAt: at }));
      const deps = updateRouteDeps({
        desktopManaged: false, managed: false, dataDir, activeTurns: () => 0, actor: () => ({ kind: "loopback" }), tellHeld,
        lifecycle: { hold: async () => null, exclusive: (work) => work() },
      });
      expect(deps.server.handoff()).toBe(true);
      expect(tellHeld).not.toHaveBeenCalled();
      deps.turnChecked(true);
      deps.turnChecked(true);
      expect(tellHeld).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

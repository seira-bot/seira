import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { flushAdminActivity, readAdminActivityRange } from "./admin-activity.ts";
import { json, readBody } from "./harness/http.ts";
import { createMoveFreeze } from "./move-freeze.ts";
import { STABLE_RUN_MS } from "./restart.ts";
import type { RequestAuth } from "./request-auth.ts";
import { createServerRestartRoutes } from "./routes/server-restart.ts";
import { dispatchRoutes } from "./routes/table.ts";
import { createUpdateCheckRoutes } from "./routes/update-check.ts";
import { createServerLifecycle } from "./server-lifecycle.ts";
import { createServerRestarter } from "./server-restart.ts";
import { createServerUpdater } from "./server-update.ts";
import type { UpdateCheck } from "./update-check.ts";

const admin = { kind: "session", session: {}, via: "cookie", scopes: ["admin", "client"] } as unknown as RequestAuth;
const available: UpdateCheck = { current: "0.1.150", install: "docker", latest: "0.1.151", available: true };
const RESTART = "/api/server/restart";
const UPDATE = "/api/updates/server";

const roots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const root of roots.splice(0)) {
    await flushAdminActivity(join(root, "data")).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

function newRoot() {
  const root = mkdtempSync(join(tmpdir(), "seira-power-"));
  roots.push(root);
  const hostDir = join(root, "seira-update");
  const dataDir = join(root, "data");
  mkdirSync(join(hostDir, "request"), { recursive: true });
  mkdirSync(join(hostDir, "status"), { recursive: true });
  mkdirSync(dataDir);
  writeFileSync(join(hostDir, "status", "runner"), "layout=installer\ndir=/opt/seira\nheld=no\n");
  writeFileSync(join(hostDir, "status", "last"), "run=3\nstate=done\nresult=updated\nat=1700000000\nran=1700000000\n");
  return { root, hostDir, dataDir };
}

/** One server's pieces, wired as server/index.ts wires them, behind the real routes. */
async function start(box: ReturnType<typeof newRoot>, options: { turns?: () => number; restart?: () => void; startedAt?: number } = {}) {
  const freeze = createMoveFreeze({ dataDir: box.dataDir });
  const turns = options.turns ?? (() => 0);
  let updater!: ReturnType<typeof createServerUpdater>;
  const lifecycle = createServerLifecycle({ moving: () => freeze.frozen(), updating: () => updater.updating() });
  updater = createServerUpdater({
    dir: box.hostDir, dataDir: box.dataDir, install: "docker", version: "0.1.150", check: async () => available, activeTurns: turns, lifecycle,
  });
  const restart = vi.fn(options.restart ?? (() => {}));
  const restarter = createServerRestarter({
    desktopManaged: false, managed: false, launcher: true, dataDir: box.dataDir, lifecycle, activeTurns: turns, restart,
    startedAt: options.startedAt ?? Date.now() - 2 * STABLE_RUN_MS, delayMs: 0,
  });
  const routes = [
    createServerRestartRoutes({ restarter, actor: () => ({ kind: "cli" }) }),
    createUpdateCheckRoutes({ check: async () => available, server: updater, actor: () => ({ kind: "cli" }) }),
  ];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: admin, json, readBody });
    if (!handled) json(res, 404, {});
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ask = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  const rows = async () => {
    await flushAdminActivity(box.dataDir);
    return readAdminActivityRange(box.dataDir, { from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) });
  };
  return { ask, rows, freeze, restart };
}

describe("restart and update through the real routes", () => {
  it("refuses a restart, and says unknown, while the update request can't be read", async () => {
    const box = newRoot();
    writeFileSync(join(box.dataDir, "server-update.json"), "not json");
    const power = await start(box);
    expect((await power.ask("GET", RESTART)).body).toMatchObject({ offered: true, wait: "unknown" });
    expect(await power.ask("POST", RESTART, {})).toMatchObject({ status: 409, body: { code: "unknown" } });
    expect(power.restart).not.toHaveBeenCalled();
  });

  it("asks before it stops a working bot, for a restart and for an update", async () => {
    const restartBox = newRoot();
    const one = await start(restartBox, { turns: () => 1 });
    expect(await one.ask("POST", RESTART, {})).toMatchObject({ status: 409, body: { code: "working" } });
    expect(one.restart).not.toHaveBeenCalled();
    expect(await one.ask("POST", RESTART, { interrupt: true })).toMatchObject({ status: 202 });
    await vi.waitFor(() => expect(one.restart).toHaveBeenCalledTimes(1));

    const updateBox = newRoot();
    const two = await start(updateBox, { turns: () => 1 });
    expect(await two.ask("POST", UPDATE, {})).toMatchObject({ status: 409, body: { code: "working" } });
    expect(await two.ask("POST", UPDATE, { id: "req-0001", interrupt: true })).toMatchObject({ status: 202, body: { request: "req-0001" } });
  });

  it("reports a failed restart to the asker, and logs it", async () => {
    const box = newRoot();
    const power = await start(box, { restart: () => { throw new Error("shutdown failed"); } });
    expect(await power.ask("POST", RESTART, { id: "req-0001" })).toMatchObject({ status: 202, body: { request: "req-0001" } });
    await vi.waitFor(async () => expect((await power.ask("GET", RESTART)).body).toMatchObject({ lastRequest: { id: "req-0001", result: "failed" } }));
    await vi.waitFor(async () => expect((await power.ask("GET", RESTART)).body.wait).toBeUndefined());
    expect((await power.rows()).map((row) => row.action)).toEqual(["restart.server", "restart.server-failed"]);
  });

  it("tells the asker, from the next process, that its restart ended, and logs it", async () => {
    const box = newRoot();
    const first = await start(box);
    expect((await first.ask("POST", RESTART, { id: "req-0001" })).status).toBe(202);
    await vi.waitFor(() => expect(first.restart).toHaveBeenCalledTimes(1));
    const request = JSON.parse(readFileSync(join(box.dataDir, "server-restart-request.json"), "utf8"));
    expect(request.id).toBe("req-0001");

    const next = await start(box, { startedAt: Date.now() + 1000 });
    const answer = await next.ask("GET", RESTART);
    expect(answer.body).toMatchObject({ offered: true, lastRequest: { id: "req-0001", result: "restarted" } });
    expect(answer.body.startedAt).not.toBe(request.startedAt);
    expect((await next.rows()).map((row) => row.action)).toEqual(["restart.server", "restart.server-done"]);
  });

  it("holds a restart while an accepted update runs", async () => {
    const box = newRoot();
    const power = await start(box);
    expect((await power.ask("POST", UPDATE, {})).status).toBe(202);
    expect((await power.ask("GET", RESTART)).body).toMatchObject({ wait: "updating" });
    expect(await power.ask("POST", RESTART, {})).toMatchObject({ status: 409, body: { code: "updating" } });
    expect(power.restart).not.toHaveBeenCalled();
  });

  it("holds both a restart and an update while a move freezes the server", async () => {
    const box = newRoot();
    const power = await start(box);
    power.freeze.freeze("https://seira-t-1.fly.dev");
    expect(await power.ask("POST", RESTART, {})).toMatchObject({ status: 409, body: { code: "moving" } });
    expect(await power.ask("POST", UPDATE, {})).toMatchObject({ status: 409, body: { code: "moving" } });
    expect(power.restart).not.toHaveBeenCalled();
    expect(power.freeze.unfreeze()).toBe(true);
    expect((await power.ask("POST", UPDATE, {})).status).toBe(202);
  });

  it("keeps the outcome of a restart whose log row can't be written, refuses a restart, and records it once storage works", async () => {
    const box = newRoot();
    const first = await start(box);
    expect((await first.ask("POST", RESTART, { id: "req-0001" })).status).toBe(202);
    await vi.waitFor(() => expect(first.restart).toHaveBeenCalledTimes(1));
    await flushAdminActivity(box.dataDir);
    rmSync(join(box.dataDir, "admin-activity"), { recursive: true, force: true });
    writeFileSync(join(box.dataDir, "admin-activity"), "not a folder");

    const next = await start(box, { startedAt: Date.now() - 2 * STABLE_RUN_MS + 1000 });
    expect((await next.ask("GET", RESTART)).body).toMatchObject({ lastRequest: { id: "req-0001", result: "restarted" } });
    expect(await next.ask("POST", RESTART, {})).toMatchObject({ status: 500, body: { code: "unrecorded" } });
    expect(next.restart).not.toHaveBeenCalled();

    rmSync(join(box.dataDir, "admin-activity"));
    expect((await next.ask("GET", RESTART)).body).toMatchObject({ lastRequest: { id: "req-0001", result: "restarted" } });
    expect((await next.rows()).filter((row) => row.action === "restart.server-done")).toHaveLength(1);
    expect((await next.ask("POST", RESTART, { id: "req-0002" })).status).toBe(202);
  });
});

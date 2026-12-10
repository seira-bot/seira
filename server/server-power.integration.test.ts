import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { createServerUpdater, START_WAIT_MS } from "./server-update.ts";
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
  writeFileSync(join(hostDir, "status", "runner"), "layout=installer\ndir=/opt/seira\nheld=no\nops=yes\n");
  writeFileSync(join(hostDir, "status", "last"), "run=3\nstate=done\nresult=updated\nat=1700000000\nran=1700000000\n");
  return { root, hostDir, dataDir };
}

/** One server's pieces, wired as server/index.ts wires them, behind the real routes. */
async function start(box: ReturnType<typeof newRoot>, options: { turns?: () => number; restart?: () => void; startedAt?: number; delayMs?: number; now?: () => number } = {}) {
  const freeze = createMoveFreeze({ dataDir: box.dataDir });
  const turns = options.turns ?? (() => 0);
  let updater!: ReturnType<typeof createServerUpdater>;
  let restarter!: ReturnType<typeof createServerRestarter>;
  const lifecycle = createServerLifecycle({ moving: () => freeze.frozen(), updating: () => updater.updating(), updateHandoff: () => updater.handoff(), recovery: () => restarter.recoveryOpen() });
  updater = createServerUpdater({
    dir: box.hostDir, dataDir: box.dataDir, install: "docker", version: "0.1.150", check: async () => available, activeTurns: turns, lifecycle,
    ...(options.now ? { now: options.now } : {}),
  });
  const restart = vi.fn(options.restart ?? (() => {}));
  restarter = createServerRestarter({
    desktopManaged: false, managed: false, launcher: true, dataDir: box.dataDir, lifecycle, activeTurns: turns, restart,
    startedAt: options.startedAt ?? Date.now() - 2 * STABLE_RUN_MS, delayMs: options.delayMs ?? 0,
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
  return { ask, rows, freeze, restart, lifecycle };
}

describe("restart and update through the real routes", () => {
  it("refuses a restart, and says updating, while the update request can't be read", async () => {
    const box = newRoot();
    writeFileSync(join(box.dataDir, "server-update.json"), "not json");
    const power = await start(box);
    expect((await power.ask("GET", RESTART)).body).toMatchObject({ offered: true, wait: "updating" });
    expect(await power.ask("POST", RESTART, {})).toMatchObject({ status: 409, body: { code: "updating" } });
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
    expect(request).toMatchObject({ id: "req-0001", stopping: true });

    const next = await start(box, { startedAt: Date.now() + 1000 });
    const answer = await next.ask("GET", RESTART);
    expect(answer.body).toMatchObject({ offered: true, lastRequest: { id: "req-0001", result: "restarted" } });
    expect(answer.body.startedAt).not.toBe(request.startedAt);
    expect((await next.rows()).map((row) => [row.action, row.target?.id])).toEqual([["restart.server", "req-0001"], ["restart.server-done", "req-0001"]]);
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
    expect(await next.ask("POST", RESTART, {})).toMatchObject({ status: 409, body: { code: "unknown" } });
    expect(next.restart).not.toHaveBeenCalled();

    rmSync(join(box.dataDir, "admin-activity"));
    expect((await next.ask("GET", RESTART)).body).toMatchObject({ lastRequest: { id: "req-0001", result: "restarted" } });
    expect((await next.rows()).filter((row) => row.action === "restart.server-done")).toHaveLength(1);
    expect((await next.ask("POST", RESTART, { id: "req-0002" })).status).toBe(202);
  });

  const dirFiles = (box: ReturnType<typeof newRoot>) => ({
    restartFile: join(box.dataDir, "server-restart-request.json"),
    pendingFile: join(box.dataDir, "server-update.json"),
    hostRequest: join(box.hostDir, "request", "request"),
  });
  const nowSeconds = () => Math.floor(Date.now() / 1000);

  it("holds new bot turns from an accepted restart, and from an accepted update", async () => {
    const restartBox = newRoot();
    const one = await start(restartBox);
    expect(one.lifecycle.turnHold()).toBeNull();
    expect((await one.ask("POST", RESTART, {})).status).toBe(202);
    expect(one.lifecycle.turnHold()).toBe("restarting");

    const updateBox = newRoot();
    const two = await start(updateBox);
    expect(two.lifecycle.turnHold()).toBeNull();
    expect((await two.ask("POST", UPDATE, {})).status).toBe(202);
    expect(two.lifecycle.turnHold()).toBe("updating");
  });

  describe("new bot turns while a restart's recovery record is open", () => {
    const record = { id: "req-0001", at: 1, startedAt: 1, actor: { kind: "cli" } };
    const recordFile = (box: ReturnType<typeof newRoot>) => join(box.dataDir, "server-restart-request.json");
    const breakLog = (box: ReturnType<typeof newRoot>) => {
      rmSync(join(box.dataDir, "admin-activity"), { recursive: true, force: true });
      writeFileSync(join(box.dataDir, "admin-activity"), "not a folder");
    };

    it("holds a new turn while the record holds an outcome with no rows, and runs it once the rows are written", async () => {
      const box = newRoot();
      writeFileSync(recordFile(box), JSON.stringify({ ...record, result: "failed" }));
      const power = await start(box);
      expect(power.lifecycle.turnHold()).toBe("unknown");
      expect((await power.ask("GET", RESTART)).status).toBe(200);
      await flushAdminActivity(box.dataDir);
      expect(existsSync(recordFile(box))).toBe(false);
      expect(power.lifecycle.turnHold()).toBeNull();
      expect(readAdminActivityRange(box.dataDir, { from: new Date(0), to: new Date("9999-12-31") }).map((row) => row.action)).toEqual(["restart.server", "restart.server-failed"]);
    });

    it("holds a new turn while the record can't be read or is invalid", async () => {
      const box = newRoot();
      mkdirSync(recordFile(box));
      const power = await start(box);
      expect(power.lifecycle.turnHold()).toBe("unknown");
      rmSync(recordFile(box), { recursive: true });
      writeFileSync(recordFile(box), "not json");
      expect(power.lifecycle.turnHold()).toBe("unknown");
      rmSync(recordFile(box));
      expect(power.lifecycle.turnHold()).toBeNull();
    });

    it("keeps holding new turns, and keeps the record, while the activity log can't be written", async () => {
      const box = newRoot();
      writeFileSync(recordFile(box), JSON.stringify({ ...record, result: "restarted" }));
      breakLog(box);
      const power = await start(box);
      await power.ask("GET", RESTART);
      expect(power.lifecycle.turnHold()).toBe("unknown");
      expect(JSON.parse(readFileSync(recordFile(box), "utf8"))).toMatchObject({ id: "req-0001", result: "restarted" });
      rmSync(join(box.dataDir, "admin-activity"));
      await power.ask("GET", RESTART);
      await flushAdminActivity(box.dataDir);
      expect(power.lifecycle.turnHold()).toBeNull();
    });
  });

  it("writes nothing when a working bot has no consent to stop", async () => {
    const box = newRoot();
    const power = await start(box, { turns: () => 1 });
    const files = dirFiles(box);
    expect(await power.ask("POST", RESTART, {})).toMatchObject({ status: 409, body: { code: "working" } });
    expect(await power.ask("POST", UPDATE, {})).toMatchObject({ status: 409, body: { code: "working" } });
    expect(power.restart).not.toHaveBeenCalled();
    for (const file of Object.values(files)) expect(existsSync(file), file).toBe(false);
    expect(await power.rows()).toHaveLength(0);
    expect(power.lifecycle.turnHold()).toBeNull();
  });

  it("answers unknown, and writes nothing, when the turn count is not a number", async () => {
    const box = newRoot();
    const power = await start(box, { turns: () => Number.NaN });
    const files = dirFiles(box);
    expect(await power.ask("POST", RESTART, { interrupt: true })).toMatchObject({ status: 409, body: { code: "unknown" } });
    expect(await power.ask("POST", UPDATE, { interrupt: true })).toMatchObject({ status: 409, body: { code: "unknown" } });
    expect(power.restart).not.toHaveBeenCalled();
    for (const file of Object.values(files)) expect(existsSync(file), file).toBe(false);
    expect(await power.rows()).toHaveLength(0);
  });

  it("answers updating, and writes nothing, when the host's run file can't be read", async () => {
    const box = newRoot();
    writeFileSync(join(box.hostDir, "status", "last"), "garbled");
    const power = await start(box);
    const files = dirFiles(box);
    expect(await power.ask("POST", RESTART, {})).toMatchObject({ status: 409, body: { code: "updating" } });
    expect(await power.ask("POST", UPDATE, {})).toMatchObject({ status: 409, body: { code: "updating" } });
    expect(power.restart).not.toHaveBeenCalled();
    for (const file of Object.values(files)) expect(existsSync(file), file).toBe(false);
    expect(await power.rows()).toHaveLength(0);
  });

  it("does not restart when the host starts an update after the restart was accepted", async () => {
    const box = newRoot();
    const power = await start(box, { delayMs: 300 });
    expect(await power.ask("POST", RESTART, { id: "req-0001" })).toMatchObject({ status: 202 });
    writeFileSync(join(box.hostDir, "status", "last"), `run=4\nstate=running\nat=${nowSeconds()}\nran=${nowSeconds()}\n`);
    await vi.waitFor(async () => expect((await power.rows()).map((row) => row.action)).toContain("restart.server-failed"), { timeout: 3000 });
    expect(power.restart).not.toHaveBeenCalled();
    expect((await power.rows()).map((row) => [row.action, row.target?.id])).toEqual([["restart.server", "req-0001"], ["restart.server-failed", "req-0001"]]);
    expect(power.lifecycle.restarting()).toBe(false);
  });

  it("carries the id the client sent on the rows of a restart", async () => {
    const box = newRoot();
    const first = await start(box);
    expect((await first.ask("POST", RESTART, { id: "req-0001" })).status).toBe(202);
    await vi.waitFor(() => expect(first.restart).toHaveBeenCalledTimes(1));
    const next = await start(box, { startedAt: Date.now() + 1000 });
    await next.ask("GET", RESTART);
    expect((await next.rows()).map((row) => [row.action, row.target?.id])).toEqual([["restart.server", "req-0001"], ["restart.server-done", "req-0001"]]);
  });

  it("carries the id the client sent on the rows of an update, and writes the end row when the host is done", async () => {
    const box = newRoot();
    const power = await start(box);
    expect((await power.ask("POST", UPDATE, { id: "req-0002" })).status).toBe(202);
    expect((await power.rows()).map((row) => [row.action, row.target?.id])).toEqual([["update.server", "req-0002"]]);
    rmSync(dirFiles(box).hostRequest);
    writeFileSync(join(box.hostDir, "status", "last"), `run=4\nstate=done\nresult=updated\nat=${nowSeconds()}\nran=${nowSeconds()}\nop=req-0002\n`);
    await power.ask("GET", UPDATE);
    expect((await power.rows()).map((row) => [row.action, row.target?.id])).toEqual([["update.server", "req-0002"], ["update.server-done", "req-0002"]]);
    expect(power.lifecycle.turnHold()).toBeNull();
  });

  it("keeps holding new turns while the host has taken an update and runs, and lifts the hold when the host writes done", async () => {
    const box = newRoot();
    let clock = Date.now();
    const power = await start(box, { now: () => clock });
    const files = dirFiles(box);
    expect((await power.ask("POST", UPDATE, { id: "req-0001" })).status).toBe(202);
    rmSync(files.hostRequest);
    clock += START_WAIT_MS + 10_000;
    expect((await power.ask("GET", UPDATE)).body).toMatchObject({ run: { outcome: "running", id: "req-0001" } });
    expect(power.lifecycle.turnHold()).toBe("updating");
    expect((await power.ask("GET", RESTART)).body).toMatchObject({ wait: "updating" });
    expect((await power.rows()).map((row) => row.action)).toEqual(["update.server"]);

    writeFileSync(join(box.hostDir, "status", "last"), `run=4\nstate=done\nresult=updated\nat=${nowSeconds()}\nran=${nowSeconds()}\nop=req-0001\n`);
    await power.ask("GET", UPDATE);
    expect(power.lifecycle.turnHold()).toBeNull();
    expect((await power.rows()).map((row) => [row.action, row.target?.id])).toEqual([["update.server", "req-0001"], ["update.server-done", "req-0001"]]);
  });

  it("does not take a run the host reported while the request file waited for the end of the request", async () => {
    const box = newRoot();
    const power = await start(box);
    const files = dirFiles(box);
    const run = (n: number, op?: string) => writeFileSync(join(box.hostDir, "status", "last"), `run=${n}\nstate=done\nresult=updated\nat=${nowSeconds()}\nran=${nowSeconds()}\n${op ? `op=${op}\n` : ""}`);
    expect((await power.ask("POST", UPDATE, { id: "req-0003" })).status).toBe(202);
    run(4);
    expect((await power.ask("GET", UPDATE)).body).toMatchObject({ run: { outcome: "requested" } });
    expect(JSON.parse(readFileSync(files.pendingFile, "utf8"))).toMatchObject({ baseline: 4 });
    expect(JSON.parse(readFileSync(files.pendingFile, "utf8"))).not.toHaveProperty("ended");

    rmSync(files.hostRequest);
    expect((await power.ask("GET", UPDATE)).body).toMatchObject({ run: { outcome: "running" } });
    expect(JSON.parse(readFileSync(files.pendingFile, "utf8"))).not.toHaveProperty("ended");
    expect(power.lifecycle.turnHold()).toBe("updating");

    run(5, "req-0000");
    expect((await power.ask("GET", UPDATE)).body).toMatchObject({ run: { outcome: "running" } });
    expect(power.lifecycle.turnHold()).toBe("updating");
    run(5, "req-0003");
    await power.ask("GET", UPDATE);
    expect(JSON.parse(readFileSync(files.pendingFile, "utf8"))).toMatchObject({ baseline: 4, ended: { by: "host" } });
    expect((await power.rows()).map((row) => [row.action, row.target?.id])).toEqual([["update.server", "req-0003"], ["update.server-done", "req-0003"]]);
    expect(power.lifecycle.turnHold()).toBeNull();
  });
});

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { flushAdminActivity, readAdminActivityRange, recordAdminAction } from "./admin-activity.ts";
import { json, readBody } from "./harness/http.ts";
import { RESTARTS_ON_ASK_ENV, STABLE_RUN_MS } from "./restart.ts";
import { requiredScope, type RequestAuth } from "./request-auth.ts";
import { createServerRestartRoutes } from "./routes/server-restart.ts";
import { dispatchRoutes } from "./routes/table.ts";
import { createServerLifecycle, turnCount } from "./server-lifecycle.ts";
import { createServerRestarter, readPending, RESTART_STALL_MS, restartRecoveryOpen, serverRestartStatus } from "./server-restart.ts";
import { serverCommand } from "./server-launcher.ts";

const failWrites = vi.hoisted(() => ({ on: false }));
vi.mock("./atomic.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./atomic.ts")>();
  return { ...real, writeFileDurably: (...args: Parameters<typeof real.writeFileDurably>) => { if (failWrites.on) throw new Error("ENOSPC"); return real.writeFileDurably(...args); } };
});

const START = 1_000_000;
const base = { offered: true, startedAt: START, now: START + STABLE_RUN_MS, hold: null, activeTurns: 0 };

describe("serverRestartStatus", () => {
  it("offers nothing and no wait when the server is not offered", () => {
    expect(serverRestartStatus({ ...base, offered: false, hold: "moving" })).toEqual({ offered: false, startedAt: START });
  });
  it("has no wait on a stable idle server, and says how many turns run", () => {
    expect(serverRestartStatus({ ...base, activeTurns: 2 })).toEqual({ offered: true, startedAt: START, activeTurns: 2 });
  });
  it("says too-soon with a retry time before a minute", () => {
    expect(serverRestartStatus({ ...base, now: START + STABLE_RUN_MS - 1 })).toEqual({ offered: true, startedAt: START, activeTurns: 0, wait: "too-soon", retryAt: START + STABLE_RUN_MS });
  });
  it("puts a lifecycle hold before too-soon", () => {
    for (const hold of ["restarting", "moving", "updating", "unknown"] as const) {
      expect(serverRestartStatus({ ...base, now: START, hold }).wait).toBe(hold);
    }
  });
});

describe("createServerLifecycle", () => {
  it("says what holds the server, restarting first, and unknown when a state can't be read", async () => {
    let moving = false, updating: () => Promise<boolean> | boolean = () => false;
    const lifecycle = createServerLifecycle({ moving: () => moving, updating: () => updating() });
    expect(await lifecycle.hold()).toBeNull();
    updating = async () => true;
    expect(await lifecycle.hold()).toBe("updating");
    moving = true;
    expect(await lifecycle.hold()).toBe("moving");
    lifecycle.setRestarting(true);
    expect(await lifecycle.hold()).toBe("restarting");
    lifecycle.setRestarting(false);
    moving = false;
    updating = async () => { throw new Error("unreadable"); };
    expect(await lifecycle.hold()).toBe("unknown");
    const broken = createServerLifecycle({ moving: () => { throw new Error("unreadable"); }, updating: () => false });
    expect(await broken.hold()).toBe("unknown");
  });

  it("holds as unknown unless every source answers exactly false", async () => {
    for (const answer of [undefined, "no", 0, null]) {
      const moving = createServerLifecycle({ moving: () => answer as never, updating: () => false });
      expect(await moving.hold(), `moving ${String(answer)}`).toBe("unknown");
      const updating = createServerLifecycle({ moving: () => false, updating: async () => answer as never });
      expect(await updating.hold(), `updating ${String(answer)}`).toBe("unknown");
    }
    expect(await createServerLifecycle({ moving: () => true, updating: () => false }).hold()).toBe("moving");
    expect(await createServerLifecycle({ moving: () => false, updating: () => true }).hold()).toBe("updating");
  });

  it("gives no turn hold while idle, restarting once a restart is accepted, and updating while an update hand-off runs", () => {
    let handoff: () => boolean = () => false;
    const lifecycle = createServerLifecycle({ moving: () => false, updating: () => false, updateHandoff: () => handoff() });
    expect(lifecycle.turnHold()).toBeNull();
    handoff = () => true;
    expect(lifecycle.turnHold()).toBe("updating");
    lifecycle.setRestarting(true);
    expect(lifecycle.turnHold()).toBe("restarting");
    lifecycle.setRestarting(false);
    expect(lifecycle.turnHold()).toBe("updating");
    handoff = () => { throw new Error("unreadable"); };
    expect(lifecycle.turnHold()).toBe("updating");
    lifecycle.setRestarting(true);
    expect(lifecycle.turnHold()).toBe("restarting");
    expect(createServerLifecycle({ moving: () => false, updating: () => false }).turnHold()).toBeNull();
  });

  it("holds apart from a restart by the other sources only, and hold() says restarting", async () => {
    let moving = false, updating: () => Promise<boolean> | boolean = () => false;
    const lifecycle = createServerLifecycle({ moving: () => moving, updating: () => updating() });
    lifecycle.setRestarting(true);
    expect(await lifecycle.holdApartFromRestart()).toBeNull();
    expect(await lifecycle.hold()).toBe("restarting");
    moving = true;
    expect(await lifecycle.holdApartFromRestart()).toBe("moving");
    moving = false;
    updating = async () => true;
    expect(await lifecycle.holdApartFromRestart()).toBe("updating");
    updating = () => { throw new Error("unreadable"); };
    expect(await lifecycle.holdApartFromRestart()).toBe("unknown");
    updating = async () => "no" as never;
    expect(await lifecycle.holdApartFromRestart()).toBe("unknown");
    expect(await lifecycle.hold()).toBe("restarting");
  });

  it("runs one request at a time, even when one fails", async () => {
    const lifecycle = createServerLifecycle({ moving: () => false, updating: () => false });
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    const first = lifecycle.exclusive(async () => { order.push("first in"); await gate; order.push("first out"); throw new Error("x"); });
    const second = lifecycle.exclusive(async () => { order.push("second"); });
    await Promise.resolve();
    expect(order).toEqual(["first in"]);
    release();
    await expect(first).rejects.toThrow("x");
    await second;
    expect(order).toEqual(["first in", "first out", "second"]);
  });
});

describe("the turn guard of createServerLifecycle", () => {
  it("holds new turns as unknown while a recovery record is open or can't be checked, and not otherwise", () => {
    let open: boolean | "throws" = true;
    const guard = createServerLifecycle({ moving: () => false, updating: () => false, recovery: () => { if (open === "throws") throw new Error("x"); return open; } });
    expect(guard.turnHold()).toBe("unknown");
    open = "throws";
    expect(guard.turnHold()).toBe("unknown");
    open = false;
    expect(guard.turnHold()).toBeNull();
    guard.setRestarting(true);
    open = true;
    expect(guard.turnHold()).toBe("restarting");
  });
});

describe("turnCount", () => {
  it("returns a whole non-negative count, and null for anything else, a throw included", () => {
    expect(turnCount(() => 0)).toBe(0);
    expect(turnCount(() => 3)).toBe(3);
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2", undefined, null]) expect(turnCount(() => bad as never), String(bad)).toBeNull();
    expect(turnCount(() => { throw new Error("unreadable"); })).toBeNull();
  });
});

describe("createServerRestarter", () => {
  let dataDir: string;
  beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "seira-restart-")); vi.useFakeTimers(); });
  afterEach(async () => { vi.useRealTimers(); await flushAdminActivity(dataDir); rmSync(dataDir, { recursive: true, force: true }); });

  const make = (extra: Partial<Parameters<typeof createServerRestarter>[0]> & { moving?: () => boolean; updating?: () => Promise<boolean> | boolean } = {}) => {
    const restart = vi.fn();
    const { moving = () => false, updating = () => false, ...rest } = extra;
    const lifecycle = extra.lifecycle ?? createServerLifecycle({ moving, updating });
    const restarter = createServerRestarter({
      desktopManaged: false, managed: false, launcher: true, dataDir, lifecycle, activeTurns: () => 0, restart,
      startedAt: START, now: () => START + STABLE_RUN_MS, ...rest,
    });
    return { restart, restarter, lifecycle };
  };
  const actor = { kind: "cli" } as const;
  const rows = async () => {
    await flushAdminActivity(dataDir);
    return readAdminActivityRange(dataDir, { from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) });
  };
  const requestFile = () => join(dataDir, "server-restart-request.json");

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

  it("refuses while moving or updating, and refuses when the update state can't be read", async () => {
    expect((await make({ moving: () => true }).restarter.request(actor)).body).toMatchObject({ code: "moving" });
    expect((await make({ updating: async () => true }).restarter.request(actor)).body).toMatchObject({ code: "updating" });
    const { restarter, restart } = make({ updating: async () => { throw new Error("unreadable"); } });
    const done = await restarter.request(actor);
    expect(done).toMatchObject({ status: 409, body: { code: "unknown" } });
    vi.runAllTimers();
    expect(restart).not.toHaveBeenCalled();
    expect(existsSync(requestFile())).toBe(false);
  });

  it("refuses while a turn runs, unless the person accepted that it stops", async () => {
    const { restarter, restart } = make({ activeTurns: () => 1 });
    expect(await restarter.request(actor)).toMatchObject({ status: 409, body: { code: "working", status: { activeTurns: 1 } } });
    expect(await restarter.request(actor, { interrupt: false })).toMatchObject({ status: 409, body: { code: "working" } });
    vi.runAllTimers();
    expect(restart).not.toHaveBeenCalled();
    expect((await restarter.request(actor, { interrupt: true })).status).toBe(202);
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
  });

  it("answers 202 with the id it was sent, or a new one", async () => {
    const named = make();
    expect(await named.restarter.request(actor, { id: "req-0001" })).toMatchObject({ status: 202, body: { request: "req-0001" } });
    const anonymous = make();
    const done = await anonymous.restarter.request(actor);
    expect(done.body.request).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("restarts once after the delay, answers 202, and refuses a second ask", async () => {
    const { restarter, restart } = make();
    const [first, second] = await Promise.all([restarter.request(actor), restarter.request(actor)]);
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ status: { wait: "restarting" } });
    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({ code: "restarting" });
    expect(restart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(1000);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it("does not start a restart while an update request on the same guard is under way", async () => {
    let updating = false;
    const lifecycle = createServerLifecycle({ moving: () => false, updating: () => updating });
    const { restarter, restart } = make({ lifecycle });
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    const update = lifecycle.exclusive(async () => { await gate; updating = true; });
    const asked = restarter.request(actor);
    release();
    await update;
    expect(await asked).toMatchObject({ status: 409, body: { code: "updating" } });
    vi.runAllTimers();
    expect(restart).not.toHaveBeenCalled();
  });

  it("records the request, not a finished restart, and keeps the request for the next process", async () => {
    const { restarter } = make();
    await restarter.request(actor, { id: "req-0001" });
    expect(await rows()).toEqual([expect.objectContaining({ action: "restart.server", category: "config", target: { kind: "server", id: "req-0001" }, actor })]);
    expect(JSON.parse(readFileSync(requestFile(), "utf8"))).toEqual({ id: "req-0001", at: START + STABLE_RUN_MS, startedAt: START, actor });
  });

  it("records a failed restart and lets a new request in when the shutdown throws", async () => {
    const { restarter, restart } = make();
    restart.mockImplementationOnce(() => { throw new Error("shutdown failed"); });
    await restarter.request(actor, { id: "req-0001" });
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(async () => expect((await restarter.status()).wait).toBeUndefined());
    expect((await restarter.status()).lastRequest).toEqual({ id: "req-0001", result: "failed" });
    expect(await rows()).toEqual([expect.objectContaining({ action: "restart.server" }), expect.objectContaining({ action: "restart.server-failed", actor })]);
    expect(existsSync(requestFile())).toBe(false);
    expect((await restarter.request(actor, { id: "req-0002" })).status).toBe(202);
  });

  it("records a failed restart when the process is still running after the stall time", async () => {
    const { restarter, restart } = make();
    await restarter.request(actor, { id: "req-0001" });
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(RESTART_STALL_MS - 1000);
    expect((await restarter.status()).wait).toBe("restarting");
    await vi.advanceTimersByTimeAsync(2000);
    await vi.waitFor(async () => expect((await restarter.status()).wait).toBeUndefined());
    expect((await restarter.status()).lastRequest).toEqual({ id: "req-0001", result: "failed" });
    expect((await rows()).at(-1)).toMatchObject({ action: "restart.server-failed", actor });
    expect(existsSync(requestFile())).toBe(false);
  });

  it("fails the request, and does not restart, when a turn started after it and the person did not accept that it stops", async () => {
    let turns = 0;
    const { restarter, restart } = make({ activeTurns: () => turns });
    await restarter.request(actor, { id: "req-0001" });
    turns = 1;
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(async () => expect((await restarter.status()).wait).toBeUndefined());
    expect(restart).not.toHaveBeenCalled();
    expect((await restarter.status()).lastRequest).toEqual({ id: "req-0001", result: "failed" });
    expect((await rows()).at(-1)).toMatchObject({ action: "restart.server-failed", actor });
    expect(existsSync(requestFile())).toBe(false);
    expect((await restarter.request(actor, { id: "req-0002", interrupt: true })).status).toBe(202);
  });

  it("restarts when a turn started after the request but the person accepted that it stops", async () => {
    let turns = 0;
    const { restarter, restart } = make({ activeTurns: () => turns });
    await restarter.request(actor, { id: "req-0001", interrupt: true });
    turns = 1;
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
  });

  it("settles a request that the last process wrote as stopping as restarted, however late the new process starts", async () => {
    const later = START + 5 * STABLE_RUN_MS;
    writeFileSync(requestFile(), JSON.stringify({ id: "req-0001", at: START + STABLE_RUN_MS, startedAt: START, actor, stopping: true }));
    const next = make({ startedAt: later, now: () => later + 1000 });
    expect((await next.restarter.status()).lastRequest).toEqual({ id: "req-0001", result: "restarted" });
    expect(await rows()).toEqual([expect.objectContaining({ action: "restart.server", actor }), expect.objectContaining({ action: "restart.server-done", actor })]);
    expect(existsSync(requestFile())).toBe(false);

    const hourLater = START + STABLE_RUN_MS + 60 * 60_000;
    writeFileSync(requestFile(), JSON.stringify({ id: "req-0002", at: START + STABLE_RUN_MS, startedAt: START, actor, stopping: true }));
    const slow = make({ startedAt: hourLater, now: () => hourLater });
    expect((await slow.restarter.status()).lastRequest).toEqual({ id: "req-0002", result: "restarted" });
    expect((await rows()).at(-1)).toMatchObject({ action: "restart.server-done", target: { id: "req-0002" } });
  });

  it("settles a request that the last process never wrote as stopping as failed, even when the new process starts a second later", async () => {
    writeFileSync(requestFile(), JSON.stringify({ id: "req-0001", at: START + STABLE_RUN_MS, startedAt: START, actor }));
    const fast = START + STABLE_RUN_MS + 1000;
    const next = make({ startedAt: fast, now: () => fast });
    expect((await next.restarter.status()).lastRequest).toEqual({ id: "req-0001", result: "failed" });
    expect(await rows()).toEqual([expect.objectContaining({ action: "restart.server", actor }), expect.objectContaining({ action: "restart.server-failed", actor })]);
    expect(existsSync(requestFile())).toBe(false);
  });

  it("writes the request as stopping before it calls restart, and not before", async () => {
    const seen: unknown[] = [];
    const { restarter, restart } = make();
    restart.mockImplementation(() => { seen.push(JSON.parse(readFileSync(requestFile(), "utf8"))); });
    await restarter.request(actor, { id: "req-0001" });
    expect(JSON.parse(readFileSync(requestFile(), "utf8"))).not.toHaveProperty("stopping");
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
    expect(seen).toEqual([{ id: "req-0001", at: START + STABLE_RUN_MS, startedAt: START, actor, stopping: true }]);
  });

  it("does not restart, and records a failure, when the request can't be written as stopping", async () => {
    const { restarter, restart, lifecycle } = make();
    expect((await restarter.request(actor, { id: "req-0001" })).status).toBe(202);
    rmSync(requestFile());
    mkdirSync(requestFile());
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(lifecycle.restarting()).toBe(false));
    expect(restart).not.toHaveBeenCalled();
    expect((await restarter.status()).lastRequest).toEqual({ id: "req-0001", result: "failed" });
    expect((await rows()).map((row) => [row.action, row.target?.id])).toEqual([["restart.server", "req-0001"], ["restart.server-failed", "req-0001"]]);
  });

  it("counts a record that is invalid, unreadable, or holds an outcome with no rows yet as an open recovery", () => {
    expect(restartRecoveryOpen(dataDir)).toBe(false);
    writeFileSync(requestFile(), "not json");
    expect(restartRecoveryOpen(dataDir)).toBe(true);
    rmSync(requestFile());
    mkdirSync(requestFile());
    expect(restartRecoveryOpen(dataDir)).toBe(true);
    rmSync(requestFile(), { recursive: true });
    const record = { id: "req-0001", at: START, startedAt: START, actor: { kind: "session", sessionId: "s1", label: "Laptop" } };
    writeFileSync(requestFile(), JSON.stringify(record));
    expect(restartRecoveryOpen(dataDir)).toBe(false);
    writeFileSync(requestFile(), JSON.stringify({ ...record, result: "failed" }));
    expect(restartRecoveryOpen(dataDir)).toBe(true);
  });

  it("holds new turns and refuses a restart while an earlier process's restart has no outcome on disk and neither the record nor the log can be written", async () => {
    const file = join(dataDir, "server-restart-request.json");
    writeFileSync(file, JSON.stringify({ id: "req-0001", at: 1, startedAt: START - 5, actor, stopping: true }));
    writeFileSync(join(dataDir, "admin-activity"), "not a folder");
    failWrites.on = true;
    try {
      let restarter!: ReturnType<typeof createServerRestarter>;
      const lifecycle = createServerLifecycle({ moving: () => false, updating: () => false, recovery: () => restarter.recoveryOpen() });
      const made = make({ lifecycle });
      restarter = made.restarter;
      expect(lifecycle.turnHold()).toBe("unknown");
      await restarter.status();
      expect(lifecycle.turnHold()).toBe("unknown");
      expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("result");
      expect(await restarter.request(actor)).toMatchObject({ status: 409, body: { code: "unknown" } });
      expect(made.restart).not.toHaveBeenCalled();
      failWrites.on = false;
      rmSync(join(dataDir, "admin-activity"));
      await restarter.status();
      expect(lifecycle.turnHold()).toBeNull();
      expect(existsSync(file)).toBe(false);
    } finally {
      failWrites.on = false;
    }
  });

  it("tells a missing record from an invalid one and an unreadable one", () => {
    expect(readPending(dataDir)).toEqual({ state: "missing" });
    writeFileSync(requestFile(), "not json");
    expect(readPending(dataDir)).toEqual({ state: "invalid" });
    writeFileSync(requestFile(), JSON.stringify({ id: 7, at: START }));
    expect(readPending(dataDir)).toEqual({ state: "invalid" });
    rmSync(requestFile());
    mkdirSync(requestFile());
    expect(readPending(dataDir)).toEqual({ state: "unreadable" });
    rmSync(requestFile(), { recursive: true });
    writeFileSync(requestFile(), JSON.stringify({ id: "req-0001", at: START, startedAt: START, actor }));
    expect(readPending(dataDir)).toMatchObject({ state: "ok", pending: { id: "req-0001" } });
  });

  it("keeps an invalid or unreadable record as it is, reports the server as unknown, refuses a request, and recovers when it reads again", async () => {
    for (const damage of ["invalid", "unreadable"] as const) {
      rmSync(requestFile(), { recursive: true, force: true });
      if (damage === "invalid") writeFileSync(requestFile(), "not json");
      else mkdirSync(requestFile());
      const { restarter, restart } = make();
      const rowsBefore = (await rows()).length;
      expect(await restarter.status(), damage).toMatchObject({ wait: "unknown" });
      expect(await restarter.request(actor, { id: "req-0009" }), damage).toMatchObject({ status: 409, body: { code: "unknown" } });
      if (damage === "invalid") expect(readFileSync(requestFile(), "utf8")).toBe("not json");
      else expect(existsSync(requestFile())).toBe(true);
      expect(await rows()).toHaveLength(rowsBefore);
      await vi.advanceTimersByTimeAsync(1000);
      expect(restart).not.toHaveBeenCalled();
      rmSync(requestFile(), { recursive: true, force: true });
      expect((await restarter.status()).wait, damage).toBeUndefined();
      expect((await restarter.request(actor, { id: `req-000${damage === "invalid" ? 1 : 2}` })).status, damage).toBe(202);
      await vi.advanceTimersByTimeAsync(300);
      await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
      rmSync(requestFile(), { force: true });
    }
  });

  it("records each of two distinct requests with its own rows, and refuses an id that was used", async () => {
    const first = make();
    expect((await first.restarter.request(actor, { id: "req-0001" })).status).toBe(202);
    expect(await first.restarter.request(actor, { id: "req-0001" })).toMatchObject({ status: 409 });
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(first.restart).toHaveBeenCalledTimes(1));
    const later = START + 5 * STABLE_RUN_MS;
    const second = make({ startedAt: later, now: () => later + STABLE_RUN_MS });
    await second.restarter.status();
    expect(await second.restarter.request(actor, { id: "req-0001" })).toMatchObject({ status: 409, body: { code: "id-used" } });
    expect((await second.restarter.request(actor, { id: "req-0002" })).status).toBe(202);
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(second.restart).toHaveBeenCalledTimes(1));
    const third = make({ startedAt: later + 5 * STABLE_RUN_MS, now: () => later + 6 * STABLE_RUN_MS });
    await third.restarter.status();
    await third.restarter.status();
    expect((await rows()).map((row) => [row.action, row.target?.id])).toEqual([
      ["restart.server", "req-0001"], ["restart.server-done", "req-0001"], ["restart.server", "req-0002"], ["restart.server-done", "req-0002"],
    ]);
  });

  it("leaves the request of the same process alone", async () => {
    writeFileSync(requestFile(), JSON.stringify({ id: "req-0001", at: START, startedAt: START, actor }));
    const { restarter } = make();
    expect((await restarter.status()).lastRequest).toBeUndefined();
    expect(existsSync(requestFile())).toBe(true);
  });

  const breakStorage = () => {
    rmSync(join(dataDir, "admin-activity"), { recursive: true, force: true });
    writeFileSync(join(dataDir, "admin-activity"), "not a folder");
  };
  const fixStorage = () => rmSync(join(dataDir, "admin-activity"), { force: true });
  const actions = async () => (await rows()).map((row) => row.action);

  it("answers 500 unwritable when the request row can't be written, then accepts a request once storage works", async () => {
    const { restarter, restart, lifecycle } = make();
    breakStorage();
    expect(await restarter.request(actor, { id: "req-0001" })).toMatchObject({ status: 409, body: { code: "unknown" } });
    expect(existsSync(requestFile())).toBe(false);
    expect(lifecycle.restarting()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(restart).not.toHaveBeenCalled();
    fixStorage();
    expect((await restarter.request(actor, { id: "req-0002" })).status).toBe(202);
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
  });

  it("keeps an outcome it could not record, refuses a restart meanwhile, and records it once, after storage works", async () => {
    const later = START + 5 * STABLE_RUN_MS;
    writeFileSync(requestFile(), JSON.stringify({ id: "req-0001", at: START + STABLE_RUN_MS, startedAt: START, actor, stopping: true }));
    breakStorage();
    const { restarter, restart } = make({ startedAt: later, now: () => later + STABLE_RUN_MS });
    const first = await restarter.status();
    expect(first.lastRequest).toEqual({ id: "req-0001", result: "restarted" });
    expect(JSON.parse(readFileSync(requestFile(), "utf8"))).toMatchObject({ id: "req-0001", result: "restarted" });
    expect(await restarter.request(actor)).toMatchObject({ status: 500, body: { code: "unrecorded" } });
    expect((await restarter.status()).lastRequest).toEqual({ id: "req-0001", result: "restarted" });
    fixStorage();
    const [one, two] = await Promise.all([restarter.status(), restarter.status()]);
    expect(one.lastRequest).toEqual({ id: "req-0001", result: "restarted" });
    expect(two.lastRequest).toEqual({ id: "req-0001", result: "restarted" });
    expect(await actions()).toEqual(["restart.server", "restart.server-done"]);
    expect(existsSync(requestFile())).toBe(false);
    await restarter.status();
    expect(await actions()).toEqual(["restart.server", "restart.server-done"]);
    expect((await restarter.request(actor)).status).toBe(202);
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
  });

  it("writes an outcome row once when two status reads race on a request of the last process", async () => {
    const later = START + 5 * STABLE_RUN_MS;
    writeFileSync(requestFile(), JSON.stringify({ id: "req-0001", at: START + STABLE_RUN_MS, startedAt: START, actor, stopping: true }));
    const { restarter } = make({ startedAt: later, now: () => later + 1000 });
    await Promise.all([restarter.status(), restarter.status(), restarter.status()]);
    expect(await actions()).toEqual(["restart.server", "restart.server-done"]);
  });

  it("keeps a failure it could not record, and the next process records it as failed, not done", async () => {
    const { restarter, restart } = make();
    restart.mockImplementationOnce(() => { throw new Error("shutdown failed"); });
    await restarter.request(actor, { id: "req-0001" });
    breakStorage();
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(async () => expect((await restarter.status()).lastRequest).toEqual({ id: "req-0001", result: "failed" }));
    await vi.waitFor(() => expect(JSON.parse(readFileSync(requestFile(), "utf8"))).toMatchObject({ id: "req-0001", result: "failed" }));
    fixStorage();
    const later = START + STABLE_RUN_MS + 1000;
    const next = make({ startedAt: later, now: () => later + 1000 });
    expect((await next.restarter.status()).lastRequest).toEqual({ id: "req-0001", result: "failed" });
    expect(await actions()).toEqual(["restart.server", "restart.server-failed"]);
    expect(existsSync(requestFile())).toBe(false);
  });

  it("says unknown, and does not restart, when the turn count can't be read", async () => {
    for (const read of [() => { throw new Error("unreadable"); }, () => Number.NaN, () => -1, () => 1.5]) {
      const { restarter, restart } = make({ activeTurns: read });
      expect(await restarter.status()).toMatchObject({ offered: true, wait: "unknown", activeTurns: 0 });
      expect(await restarter.request(actor, { interrupt: true })).toMatchObject({ status: 409, body: { code: "unknown" } });
      await vi.advanceTimersByTimeAsync(1000);
      expect(restart).not.toHaveBeenCalled();
    }
  });

  it("puts the request id on both rows of a restart", async () => {
    const { restarter } = make();
    await restarter.request(actor, { id: "req-0001" });
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(async () => expect((await restarter.status()).wait).toBe("restarting"));
    const later = START + 5 * STABLE_RUN_MS;
    const next = make({ startedAt: later, now: () => later + 1000 });
    await next.restarter.status();
    expect((await rows()).map((row) => [row.action, row.target])).toEqual([
      ["restart.server", { kind: "server", id: "req-0001" }],
      ["restart.server-done", { kind: "server", id: "req-0001" }],
    ]);
    const failed = make();
    failed.restart.mockImplementationOnce(() => { throw new Error("shutdown failed"); });
    await failed.restarter.request(actor, { id: "req-0002" });
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(async () => expect((await failed.restarter.status()).lastRequest).toEqual({ id: "req-0002", result: "failed" }));
    expect((await rows()).at(-1)).toMatchObject({ action: "restart.server-failed", target: { kind: "server", id: "req-0002" } });
  });

  it("holds new turns before the request file exists", async () => {
    const lifecycle = createServerLifecycle({ moving: () => false, updating: () => false });
    const seen: boolean[] = [];
    const set = lifecycle.setRestarting;
    lifecycle.setRestarting = (on) => {
      if (on) seen.push(existsSync(requestFile()));
      set(on);
    };
    const { restarter } = make({ lifecycle });
    expect((await restarter.request(actor, { id: "req-0001" })).status).toBe(202);
    expect(seen).toEqual([false]);
    expect(existsSync(requestFile())).toBe(true);
    expect(lifecycle.turnHold()).toBe("restarting");
  });

  it("answers 409 unknown, leaves no request file and no hold when the activity folder is a file", async () => {
    const { restarter, restart, lifecycle } = make();
    breakStorage();
    expect(await restarter.request(actor, { id: "req-0001" })).toMatchObject({ status: 409, body: { code: "unknown" } });
    expect(existsSync(requestFile())).toBe(false);
    expect(lifecycle.turnHold()).toBeNull();
    expect(lifecycle.restarting()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(restart).not.toHaveBeenCalled();
  });

  it("answers 409 unknown for a turn count that is not a number, with no file and no rows", async () => {
    const { restarter, restart, lifecycle } = make({ activeTurns: () => Number.NaN });
    expect(await restarter.request(actor, { id: "req-0001", interrupt: true })).toMatchObject({ status: 409, body: { code: "unknown" } });
    expect(existsSync(requestFile())).toBe(false);
    expect(await rows()).toHaveLength(0);
    expect(lifecycle.turnHold()).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(restart).not.toHaveBeenCalled();
  });

  it("reads the turn count again, not the one the status read just before", async () => {
    let reads = 0;
    const { restarter } = make({ activeTurns: () => (reads++ === 0 ? 0 : 1) });
    expect(await restarter.request(actor, { id: "req-0001" })).toMatchObject({ status: 409, body: { code: "working" } });
    expect(reads).toBe(2);
    expect(existsSync(requestFile())).toBe(false);
    expect(await rows()).toHaveLength(0);
  });

  it("fails the restart, once, when an update starts between the accepted request and the delayed restart", async () => {
    let updating = false;
    const { restarter, restart, lifecycle } = make({ updating: () => updating });
    expect((await restarter.request(actor, { id: "req-0001" })).status).toBe(202);
    updating = true;
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(lifecycle.restarting()).toBe(false));
    expect(restart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(RESTART_STALL_MS + 1000);
    expect((await rows()).map((row) => [row.action, row.target?.id])).toEqual([["restart.server", "req-0001"], ["restart.server-failed", "req-0001"]]);
    expect(existsSync(requestFile())).toBe(false);
  });

  it("fails the restart when a move starts before the delayed restart", async () => {
    let moving = false;
    const { restarter, restart, lifecycle } = make({ moving: () => moving });
    await restarter.request(actor, { id: "req-0001" });
    moving = true;
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(lifecycle.restarting()).toBe(false));
    expect(restart).not.toHaveBeenCalled();
    expect(await actions()).toEqual(["restart.server", "restart.server-failed"]);
  });

  describe("after a crash", () => {
    const later = START + 5 * STABLE_RUN_MS;
    const earlier = { id: "req-0001", at: START + STABLE_RUN_MS, startedAt: START, actor };
    const stamp = (action: string) => recordAdminAction(dataDir, { category: "config", action, target: { kind: "server", id: "req-0001" }, actor });

    it("writes the request row and the outcome row of a request that has no row, then removes the file", async () => {
      writeFileSync(requestFile(), JSON.stringify({ ...earlier, stopping: true }));
      const next = make({ startedAt: later, now: () => later + 1000 });
      await next.restarter.status();
      expect((await rows()).map((row) => [row.action, row.target])).toEqual([
        ["restart.server", { kind: "server", id: "req-0001" }],
        ["restart.server-done", { kind: "server", id: "req-0001" }],
      ]);
      expect(existsSync(requestFile())).toBe(false);
    });

    it("writes nothing more when the log already has both rows of a decided request", async () => {
      await stamp("restart.server");
      await stamp("restart.server-done");
      writeFileSync(requestFile(), JSON.stringify({ ...earlier, result: "restarted" }));
      const next = make({ startedAt: later, now: () => later + 1000 });
      expect((await next.restarter.status()).lastRequest).toEqual({ id: "req-0001", result: "restarted" });
      expect(await actions()).toEqual(["restart.server", "restart.server-done"]);
      expect(existsSync(requestFile())).toBe(false);
    });

    it("writes no done row and no second failed row when the log already holds the failed row", async () => {
      await stamp("restart.server");
      await stamp("restart.server-failed");
      writeFileSync(requestFile(), JSON.stringify(earlier));
      const next = make({ startedAt: later, now: () => later + 1000 });
      await next.restarter.status();
      expect(await actions()).toEqual(["restart.server", "restart.server-failed"]);
      expect(existsSync(requestFile())).toBe(false);
    });
  });

  it("fails the restart when the count turns unreadable before the delay fires", async () => {
    let read: () => number = () => 0;
    const { restarter, restart, lifecycle } = make({ activeTurns: () => read() });
    await restarter.request(actor, { id: "req-0001" });
    read = () => Number.NaN;
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(lifecycle.restarting()).toBe(false));
    expect(restart).not.toHaveBeenCalled();
    expect(await actions()).toEqual(["restart.server", "restart.server-failed"]);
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
        request: async (_actor, body) => { calls.push(`request ${JSON.stringify(body)}`); return { status: 202, body: { ok: true } }; },
        recoveryOpen: () => false,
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
    expect((await fetch(`${url}/api/server/restart`, { method: "POST", body: JSON.stringify({ interrupt: true }) })).status).toBe(202);
    expect((await fetch(`${url}/api/server/restart`, { method: "POST", body: JSON.stringify({ interrupt: "yes" }) })).status).toBe(400);
    for (const id of ["x", "has space!!", "a".repeat(65), 7]) {
      expect((await fetch(`${url}/api/server/restart`, { method: "POST", body: JSON.stringify({ id }) })).status, String(id)).toBe(400);
    }
    expect((await fetch(`${url}/api/server/restart`, { method: "POST", body: JSON.stringify({ id: "req-0001", interrupt: true }) })).status).toBe(202);
    expect((await fetch(`${url}/api/server/restart`, { method: "DELETE" })).status).toBe(404);
    expect(calls).toEqual(["status", "request {}", 'request {"interrupt":true}', 'request {"id":"req-0001","interrupt":true}']);
    const loopback = await serve({ kind: "loopback", scopes: ["admin"] }, calls);
    const refused = await fetch(`${loopback}/api/server/restart`, { method: "POST" });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "admin_only" });
    expect(calls).toHaveLength(4);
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

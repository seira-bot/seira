import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createCloneMove } from "./clone-move.ts";
import { createCloneTarget, GRANT_MS, STAGE_MS } from "./target.ts";

const dirs: string[] = [];
beforeEach(() => { vi.useFakeTimers({ now: 1_000_000 }); });
afterEach(() => { vi.useRealTimers(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function installation(name: string) {
  const dataDir = mkdtempSync(join(tmpdir(), "clone-target-"));
  dirs.push(dataDir);
  writeFileSync(join(dataDir, "environment-id"), name);
  return createCloneMove({ dataDir, installation: name });
}
function sides(scopes = ["admin", "client"]) {
  const old = installation("old"), move = installation("new");
  const state = { busy: false, occupied: false, problem: null as string | null, restarts: 0, ended: [] as string[] };
  const target = createCloneTarget({
    move, problem: () => state.problem, occupied: () => state.occupied, whileIdle: (work) => work(), restart: () => { state.restarts += 1; },
    host: { busy: () => state.busy, rest: async () => true, waitsFor: () => ["turns"], drain: { stop: async () => {}, idle: () => true } },
    pair: { redeem: (code) => code === "right" ? { ok: true, token: "t", session: { id: "s", scopes } as never } : { ok: false, status: 401, code: "pairing_code_wrong", error: "Wrong code." } as never, end: (id) => { state.ended.push(id); } },
  });
  return { old, move, target, state };
}

it("needs an admin's code, and keeps no session of it", () => {
  const { target, state } = sides();
  expect(() => target.open("wrong", "x")).toThrow("Wrong code");
  expect(target.open("right", "x").identity.installation).toBe("new");
  expect(state.ended).toEqual(["s"]);
  const guest = sides(["client"]);
  expect(() => guest.target.open("right", "x")).toThrow("as an admin");
  expect(guest.state.ended).toEqual(["s"]);
});

it("stages only with the newest grant, in its time, on a server that is empty and at rest", async () => {
  const { old, target, state, move } = sides();
  const first = target.open("right", "x"), { grant } = target.open("right", "x");
  const { operation, source } = old.source.reserve(first.identity);
  const stage = (with_ = grant) => target.stage(with_, operation, source);
  await expect(stage(first.grant)).rejects.toThrow("has ended");
  await expect(stage("")).rejects.toThrow("has ended");
  state.occupied = true;
  await expect(stage()).rejects.toThrow("isn't empty");
  state.occupied = false;
  state.busy = true;
  await expect(stage()).rejects.toThrow("still busy (turns)");
  state.busy = false;
  expect(move.target.current()).toBeNull();
  const staged = await stage();
  expect(await stage()).toEqual(staged);
  await expect(target.stage(grant, crypto.randomUUID(), source)).rejects.toThrow("another clone");
  await expect(target.stage(grant, operation, { ...source, installation: "third" })).rejects.toThrow("another clone");
  vi.setSystemTime(Date.now() + GRANT_MS);
  await expect(stage()).rejects.toThrow("has ended");
});

it("ends a staged clone at its time, once, and starts again to clean up", async () => {
  const { old, target, state, move } = sides();
  const { identity, grant } = target.open("right", "x");
  const { operation, source } = old.source.reserve(identity);
  const staged = await target.stage(grant, operation, source);
  vi.advanceTimersByTime(STAGE_MS - 1);
  expect(target.status(operation)).toEqual({ state: "staged", staged });
  vi.advanceTimersByTime(1);
  expect([target.status(operation), state.restarts]).toEqual([{ state: "expired" }, 1]);
  const late = old.source.freeze(operation, { staged, busy: () => false, automations: () => [] });
  expect(() => target.commit(operation, late)).toThrow("too long");
  expect([move.held(), state.restarts]).toEqual([true, 1]);
  expect((await target.revoke(operation, old.source.undo(operation))).kind).toBe("stopped");
});

it("doesn't end a clone that took over", async () => {
  const { old, target, state } = sides();
  const { identity, grant } = target.open("right", "x");
  const { operation, source } = old.source.reserve(identity);
  const staged = await target.stage(grant, operation, source);
  target.commit(operation, old.source.freeze(operation, { staged, busy: () => false, automations: () => [] }));
  target.release(grant, operation);
  vi.advanceTimersByTime(STAGE_MS * 2);
  expect([target.status(operation).state, state.restarts]).toEqual(["committed", 0]);
});

it("answers a stranger's request without writing a record", async () => {
  const { target, move } = sides();
  const operation = crypto.randomUUID();
  expect(() => target.status(operation)).toThrow("doesn't know");
  expect(() => target.commit(operation, {})).toThrow("doesn't know");
  await expect(target.revoke(operation, {})).rejects.toThrow("doesn't know");
  expect(move.target.current()).toBeNull();
});

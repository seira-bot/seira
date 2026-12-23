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
  const state = { busy: false, occupied: false, problem: null as string | null, restarts: 0, spent: 0, here: true, rest: async () => {} };
  const target = createCloneTarget({
    move, version: "1.2.3", copy: { heldUp: () => null, here: () => state.here, view: () => ({ step: state.here ? "done" : "none" }) }, needs: () => [],
    problem: () => state.problem, inUse: () => state.occupied ? "a room" : null, whileIdle: (work) => work(), restart: () => { state.restarts += 1; },
    host: { busy: () => state.busy, rest: async () => { await state.rest(); return true; }, waitsFor: () => ["turns"], drain: { stop: async () => {}, idle: () => true } },
    spendCode: (code) => {
      if (code === "setup") return "setup";
      if (code !== "right") return { ok: false, status: 401, code: "pairing_code_wrong", error: "Wrong code." } as never;
      state.spent += 1;
      return { ok: true, scopes: scopes as never };
    },
  });
  return { old, move, target, state };
}

it("needs an admin's code before it says anything of itself", () => {
  const { target, state } = sides();
  state.problem = "The helper in /srv/somewhere is too old.";
  expect(() => target.open("wrong", "x")).toThrow("Wrong code");
  expect(() => target.open("setup", "x")).toThrow("Sign in to the new server with it first");
  expect(() => sides(["client"]).target.open("right", "x")).toThrow("as an admin");
  expect(state.spent).toBe(0);
  expect(() => target.open("right", "x")).toThrow("/srv/somewhere");
  state.problem = null;
  expect(target.open("right", "x").identity.installation).toBe("new");
});

it("stages only with the newest grant, in its time, on a server that is empty and at rest", async () => {
  const { old, target, state, move } = sides();
  const first = target.open("right", "x"), { grant } = target.open("right", "x");
  const { operation, source } = old.source.reserve(first.identity);
  const stage = (with_ = grant) => target.stage(with_, operation, source);
  await expect(stage(first.grant)).rejects.toThrow("has ended");
  await expect(stage("")).rejects.toThrow("has ended");
  state.problem = "Its helper is too old.";
  await expect(stage()).rejects.toThrow("too old");
  state.problem = null;
  state.occupied = true;
  await expect(stage()).rejects.toThrow("isn't empty: it holds a room");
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
  expect(target.status(operation)).toEqual({ state: "staged", staged, copy: { step: "done" } });
  vi.advanceTimersByTime(1);
  expect([target.status(operation), state.restarts]).toEqual([{ state: "expired" }, 1]);
  const late = old.source.freeze(operation, { staged, busy: () => false, automations: () => [] });
  expect(() => target.commit(operation, late)).toThrow("too long");
  expect([move.held(), state.restarts]).toEqual([true, 1]);
  expect((await target.revoke(operation, old.source.undo(operation))).kind).toBe("stopped");
});

it("doesn't end a clone that took over", async () => {
  const { old, target, state, move } = sides();
  const { identity, grant } = target.open("right", "x");
  const { operation, source } = old.source.reserve(identity);
  const staged = await target.stage(grant, operation, source);
  const frozen = old.source.freeze(operation, { staged, busy: () => false, automations: () => [] });
  expect(() => target.commit(operation, frozen), "it started without the data").toThrow("data isn't here yet");
  move.target.copying(operation, { restore: crypto.randomUUID(), freeze: crypto.randomUUID() });
  expect(() => target.commit(operation, frozen), "it took data from before the freeze").toThrow("data isn't here yet");
  move.target.copying(operation, { restore: crypto.randomUUID(), freeze: frozen.freeze! });
  state.here = false;
  expect(() => target.commit(operation, frozen), "its restore didn't run").toThrow("data isn't here yet");
  state.here = true;
  target.commit(operation, frozen);
  expect(() => target.cancel(operation, old.source.undo(operation))).toThrow("doesn't belong");
  vi.advanceTimersByTime(STAGE_MS * 2);
  expect([target.status(operation).state, state.restarts]).toEqual(["committed", 0]);
});

it("ends a staged clone on the old server's signed word alone, and again after a lost answer", async () => {
  const { old, target, state } = sides();
  const { identity, grant } = target.open("right", "x");
  const { operation, source } = old.source.reserve(identity);
  await target.stage(grant, operation, source);
  expect(() => target.cancel(operation, {})).toThrow("doesn't belong");
  expect([target.status(operation).state, state.restarts]).toEqual(["staged", 0]);
  const word = old.source.cancel(operation);
  vi.setSystemTime(Date.now() + GRANT_MS);
  expect([target.cancel(operation, word), target.cancel(operation, word)]).toEqual([{ state: "expired" }, { state: "expired" }]);
  expect(state.restarts).toBe(1);
  expect(() => old.source.freeze(operation, { staged: null, busy: () => false, automations: () => [] })).toThrow("no longer possible");
});

it("doesn't stage a clone that was cancelled while this server came to rest", async () => {
  const { old, target, state, move } = sides();
  const { identity, grant } = target.open("right", "x");
  const { operation, source } = old.source.reserve(identity);
  let go!: () => void;
  state.rest = () => new Promise<void>((done) => { go = done; });
  const staging = target.stage(grant, operation, source);
  const refused = expect(staging).rejects.toThrow("was cancelled");
  await vi.waitFor(() => { expect(go).toBeDefined(); });
  expect(() => target.cancel(operation, {})).toThrow("doesn't know");
  expect(target.cancel(operation, old.source.cancel(operation))).toEqual({ state: "expired" });
  go();
  await refused;
  expect([move.target.current(), move.held(), state.restarts]).toEqual([null, false, 0]);
});

it("answers a stranger's request without writing a record", async () => {
  const { target, move } = sides();
  const operation = crypto.randomUUID();
  expect(() => target.status(operation)).toThrow("doesn't know");
  expect(() => target.commit(operation, {})).toThrow("doesn't know");
  expect(() => target.cancel(operation, {})).toThrow("doesn't know");
  await expect(target.revoke(operation, {})).rejects.toThrow("doesn't know");
  expect(move.target.current()).toBeNull();
});

it("can be used again after an undo that came before the data", async () => {
  const { old, target, state, move } = sides();
  const { identity, grant } = target.open("right", "x");
  const { operation, source } = old.source.reserve(identity);
  const staged = await target.stage(grant, operation, source);
  old.source.freeze(operation, { staged, busy: () => false, automations: () => [] });
  const proof = await target.revoke(operation, old.source.undo(operation));
  expect(old.source.resume(operation, proof)).toEqual([]);
  expect([target.status(operation), move.held(), state.restarts]).toEqual([{ state: "expired" }, true, 1]);
});

it("says that only a restart by hand helps when a restore waits for one", async () => {
  const { old, move } = sides();
  const target = createCloneTarget({
    move, version: "1", needs: () => [], problem: () => null, inUse: () => null, whileIdle: (work) => work(), restart: () => {}, spendCode: () => ({ ok: true, scopes: ["admin"] }),
    copy: { here: () => false, view: () => ({ step: "restarting" }), heldUp: () => "Restart it by hand." },
    host: { busy: () => false, rest: async () => true, waitsFor: () => [], drain: { stop: async () => {}, idle: () => false } },
  });
  const { identity, grant } = target.open("right", "x");
  const { operation, source } = old.source.reserve(identity);
  old.source.freeze(operation, { staged: await target.stage(grant, operation, source), busy: () => false, automations: () => [] });
  await expect(target.revoke(operation, old.source.undo(operation))).rejects.toThrow("Restart it by hand.");
  expect(target.status(operation).state).toBe("expired");
});

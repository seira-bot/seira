import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { MoveAutomations } from "../move-freeze.ts";
import { enabledAutomations, restoreAutomations } from "./automations.ts";
import { commitWithData } from "../testing/clone-copy.ts";
import { type CloneDrain, createCloneMove } from "./clone-move.ts";
import { createFinisher } from "./finish.ts";
import { createServerWork, type WorkKind } from "./work.ts";

const folders: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });
const quiet: WorkKind = { name: "quiet", running: () => false };

describe("what runs on this server", () => {
  it("is busy with work that runs, that waits, or that it can't tell", () => {
    const busy = (...kinds: WorkKind[]) => createServerWork({ kinds: [quiet, ...kinds] }).busy();
    expect(busy()).toBe(false);
    expect(busy({ name: "a", running: () => true })).toBe(true);
    expect(busy({ name: "a", running: () => false, waiting: () => true })).toBe(true);
    expect(busy({ name: "a", running: () => { throw new Error("unread"); } })).toBe(true);
    expect(busy({ name: "a", running: () => undefined as unknown as boolean })).toBe(true);
  });

  it("stops each kind within its own time, whatever another one does, and again when a start was on its way", async () => {
    const log: string[] = [];
    let turns = 1, stops = 0;
    const { drain } = createServerWork({ settleMs: 5_000, log: (line) => log.push(line), kinds: [
      { name: "stuck", running: () => turns > 0, stop: () => new Promise(() => {}), limitMs: 20 },
      { name: "failing", running: () => turns > 0, stop: () => { throw new Error("no answer"); } },
      { name: "turns", running: () => turns > 0, stop: () => { stops += 1; if (stops === 2) turns = 0; } },
      { name: "parts", running: () => false, waiting: () => true },
    ] });
    await drain.stop();
    expect(stops).toBe(2);
    expect(drain.idle(), "what only waits can't start").toBe(true);
    expect(log.join("\n")).toContain("stopping stuck takes longer than 20 ms");
    expect(log.join("\n")).toContain("could not stop failing (no answer)");
  });

  it("gives up after its time, and is not idle while it can't tell", async () => {
    const log: string[] = [];
    const { drain } = createServerWork({ settleMs: 50, log: (line) => log.push(line), kinds: [{ name: "engines", running: () => { throw new Error("no list"); } }] });
    await drain.stop();
    expect(log).toEqual(["clone move: still running: engines"]);
    expect(drain.idle()).toBe(false);
  });

  it("closes idle sessions for a freeze, and nothing while there is work", async () => {
    let open = true, working = true, cut = 0;
    const work = createServerWork({ settleMs: 1_000, kinds: [
      { name: "turns", running: () => working, stop: () => { cut += 1; } },
      { name: "sessions", running: () => open, stop: () => { open = false; }, rests: true },
    ] });
    expect(await work.rest()).toBe(false);
    expect(open).toBe(true);
    working = false;
    expect(work.busy()).toBe(true);
    expect(await work.rest()).toBe(true);
    expect([work.busy(), cut]).toEqual([false, 0]);
  });

  it("cuts off no turn that begins while it closes idle sessions", async () => {
    vi.useFakeTimers();
    let working = false, stops = 0;
    const work = createServerWork({ kinds: [
      { name: "turns", running: () => working },
      { name: "sessions", running: () => true, stop: () => { stops += 1; }, rests: true },
    ] });
    let said: boolean | undefined;
    void work.rest().then((rested) => { said = rested; });
    await vi.advanceTimersByTimeAsync(500);
    expect([said, stops]).toEqual([undefined, 1]);
    working = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect([said, stops]).toEqual([false, 1]);
  });

  it("tells a stop with several steps once work begins that it must not cut off, and a drain never", async () => {
    let working = false;
    const asked: boolean[] = [];
    const work = createServerWork({ settleMs: 0, kinds: [
      { name: "turns", running: () => working },
      { name: "sessions", running: () => true, rests: true, stop: async (goOn) => { asked.push(goOn()); working = true; await Promise.resolve(); asked.push(goOn()); } },
    ] });
    expect(await work.rest()).toBe(false);
    expect(asked).toEqual([true, false]);
    await work.drain.stop();
    expect(asked.slice(2)).toEqual([true, true]);
  });

  it("closes sessions again that stay open, while there is no work", async () => {
    vi.useFakeTimers();
    let stops = 0;
    const work = createServerWork({ kinds: [{ name: "sessions", running: () => stops < 2, stop: () => { stops += 1; }, rests: true }] });
    const rested = work.rest();
    await vi.advanceTimersByTimeAsync(3_000);
    expect([await rested, stops]).toEqual([true, 2]);
  });

  it("closes sessions in a drain even when none is seen to run", async () => {
    let stops = 0;
    const { drain } = createServerWork({ kinds: [{ name: "sessions", running: () => false, stop: () => { stops += 1; }, rests: true }] });
    await drain.stop();
    expect(stops).toBe(1);
  });
});

function automations(on: Record<string, boolean>, { stuck = false } = {}) {
  const updated: string[] = [];
  const list = (kind: string) => Object.entries(on).filter(([key]) => key.startsWith(`${kind}:`)).map(([key, enabled]) => ({ id: key.slice(kind.length + 1), botId: "b", enabled, nextRunAt: enabled ? 1 : null }));
  const update = (kind: string) => (id: string, { enabled }: { enabled: boolean }) => { updated.push(`${kind}:${id}`); if (!stuck) on[`${kind}:${id}`] = enabled; };
  return { updated, from: {
    routines: () => ({ listRoutines: () => list("routine"), update: update("routine") }),
    calls: () => ({ list: () => list("call"), switchOff: (id: string) => { on[`call:${id}`] = false; return true; } }),
    webhooks: () => ({ list: () => list("webhook"), update: update("webhook") }),
    appEvents: () => ({ list: () => list("app-event"), update: async (id: string, patch: { enabled: boolean }) => update("app-event")(id, patch) }),
    waits: () => ({ all: () => list("wait"), cancel: (id: string) => delete on[`wait:${id}`] }),
  } as unknown as MoveAutomations };
}

describe("the automations of a source", () => {
  it("lists what is on, of every kind, and fails when one kind can't be told", () => {
    const { from } = automations({ "routine:a": true, "routine:b": false, "call:c": true, "webhook:d": true, "app-event:e": true, "app-event:f": false, "wait:g": true });
    expect(enabledAutomations(from)).toEqual(["routine:a", "call:c", "webhook:d", "app-event:e", "wait:g"]);
    for (const list of ["routines", "calls", "webhooks", "appEvents", "waits"]) expect(() => enabledAutomations({ ...from, [list]: () => null }), list).toThrow("not read yet");
  });

  it("leaves on only what was on at the freeze", async () => {
    const on: Record<string, boolean> = { "routine:kept": true, "routine:lost": false, "routine:off": false, "routine:stray": true, "webhook:lost": false, "app-event:stray": true, "call:stray": true };
    const { from, updated } = automations(on), log: string[] = [];
    await restoreAutomations(from, ["routine:kept", "routine:lost", "webhook:lost", "wait:gone"], (line) => log.push(line));
    expect(on).toEqual({ "routine:kept": true, "routine:lost": true, "routine:off": false, "routine:stray": false, "webhook:lost": true, "app-event:stray": false, "call:stray": false });
    expect(updated).not.toContain("routine:kept");
    expect(log).toEqual(["clone move: could not switch wait:gone back on (it is gone)"]);
  });

  it("fails while one that was off stays on", async () => {
    const { from } = automations({ "routine:stray": true }, { stuck: true });
    await expect(restoreAutomations(from, [])).rejects.toThrow("still on");
  });
});

describe("what a restart cut off", () => {
  const calm: CloneDrain = { stop: async () => {}, idle: () => true };
  function pair() {
    const dir = () => { const made = mkdtempSync(join(tmpdir(), "seira-clone-finish-")); folders.push(made); return made; };
    const [a, b] = [dir(), dir()];
    const source = () => createCloneMove({ dataDir: a, installation: "source" }), target = () => createCloneMove({ dataDir: b, installation: "target" });
    const [one, two] = [source(), target()];
    const { operation } = one.source.reserve(two.identity());
    const staged = two.target.stage({ operation, source: one.identity(), expiresAt: Date.now() + 60_000, busy: () => false });
    commitWithData(two, operation, one.source.freeze(operation, { staged, busy: () => false, automations: () => ["routine:a"] }));
    return { operation, one, two, source, target };
  }

  it("tries a revocation again until nothing runs, and stays held", async () => {
    const { operation, one, two, target } = pair();
    await expect(two.target.revoke(operation, one.source.undo(operation), { ...calm, idle: () => false })).rejects.toThrow("still working");
    const move = target(), log: string[] = [];
    let looks = 0;
    const finish = createFinisher({ move, drain: { ...calm, idle: () => (looks += 1) > 2 }, restore: async () => {}, retryMs: 1, log: (line) => log.push(line) });
    await Promise.all([finish(), finish()]);
    expect([move.target.state(operation), looks, log.length]).toEqual(["revoked", 3, 2]);
    expect(move.held()).toBe(true);
  });

  it("holds a resuming source until its automations are back", async () => {
    const { operation, one, two, source } = pair();
    one.source.resume(operation, await two.target.revoke(operation, one.source.undo(operation), calm));
    const move = source(), started = vi.fn();
    move.whileFree(started, () => {});
    let tries = 0;
    const heldAt: boolean[] = [];
    await createFinisher({ move, drain: calm, retryMs: 1, log: () => {}, restore: async (saved) => {
      heldAt.push(move.held());
      expect(saved).toEqual(["routine:a"]);
      expect(started).not.toHaveBeenCalled();
      if ((tries += 1) < 2) throw new Error("unread");
    } })();
    expect([move.source.state(operation), heldAt, move.held(), started.mock.calls.length]).toEqual(["resumed", [true, true], false, 1]);
  });

  it("does nothing on a server with nothing to finish", async () => {
    const { source } = pair();
    const restore = vi.fn(), move = source();
    await createFinisher({ move, drain: calm, restore })();
    expect(restore).not.toHaveBeenCalled();
    expect(move.held()).toBe(true);
  });
});

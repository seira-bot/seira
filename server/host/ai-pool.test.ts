import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ModelSelection } from "../../shared/wire.ts";
import type { AiPoolConfig } from "../ai-pool.ts";
import { createAiPool, IN_USE_MS, WARM_MS } from "./ai-pool.ts";

const on = (instanceId: string): ModelSelection => ({ instanceId, model: `${instanceId}-model` });
const NAMES: Record<string, string> = { a: "Alpha", b: "Beta", c: "Gamma" };
const NOW = 1_000_000;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const fileIn = () => {
  const dir = mkdtempSync(join(tmpdir(), "seira-ai-pool-"));
  dirs.push(dir);
  return join(dir, "ai-pool-threads.json");
};

interface Over {
  pool?: Partial<AiPoolConfig> | null; thread?: ModelSelection | null; bot?: ModelSelection | null;
  usage?: Record<string, number | null>; resets?: Record<string, number | null>; blocked?: string[]; hidden?: string[]; paid?: string[]; moveOk?: boolean;
  file?: string; now?: () => number; maxTracked?: number; mark?: "auto" | "pinned";
}

function setup(over: Over = {}) {
  const pool: AiPoolConfig | undefined = over.pool === null ? undefined : { enabled: true, mode: "even", members: [on("a"), on("b"), on("c")], ...over.pool };
  const own = over.thread === undefined ? { instanceId: "a", model: "mine" } : over.thread;
  const state = { thread: own, usage: { a: 20, b: 80, c: 60, ...over.usage } as Record<string, number | null>, resets: { ...over.resets } as Record<string, number | null> };
  const moveTo = vi.fn((_bot: string, _thread: string, _from: ModelSelection, to: ModelSelection) => {
    if (over.moveOk === false) return false;
    state.thread = { instanceId: to.instanceId, model: to.model };
    return true;
  });
  const note = vi.fn();
  const markThread = vi.fn();
  const make = () => createAiPool({
    ...(over.file ? { file: over.file } : {}),
    ...(over.maxTracked ? { maxTrackedThreads: over.maxTracked } : {}),
    config: () => pool,
    threadModel: () => state.thread,
    threadMark: () => over.mark,
    markThread,
    botModel: () => (over.bot === undefined ? own : over.bot),
    reading: (id) => ({ remaining: state.usage[id] ?? null, resetsAt: state.resets[id] ?? null }),
    paid: (id) => Boolean(over.paid?.includes(id)),
    hidden: (id) => Boolean(over.hidden?.includes(id)),
    canRun: (_bot, _thread, _from, to) => !over.blocked?.includes(to.instanceId),
    moveTo, note, engineName: (id) => NAMES[id] ?? id,
    now: over.now ?? (() => NOW),
  });
  return { instance: make(), make, moveTo, note, markThread, state, pool };
}

describe("AI pool placement", () => {
  it("does nothing while the pool is off or too small", () => {
    const pools: Array<Partial<AiPoolConfig> | null> = [null, { enabled: false }, { members: [on("a")] }];
    for (const pool of pools) {
      const { instance, moveTo } = setup({ pool });
      expect(instance.place("bot", "t")).toBe(false);
      expect(moveTo).not.toHaveBeenCalled();
    }
  });

  it("does nothing when the conversation has no AI or one outside the pool", () => {
    expect(setup({ thread: null }).instance.place("bot", "t")).toBe(false);
    const { instance, moveTo } = setup({ thread: on("zzz"), bot: on("zzz") });
    expect(instance.place("bot", "t")).toBe(false);
    expect(moveTo).not.toHaveBeenCalled();
  });

  it("moves once to the member with more usage left and says so", () => {
    const { instance, moveTo, note } = setup();
    expect(instance.place("bot", "t")).toBe(true);
    expect(moveTo).toHaveBeenCalledTimes(1);
    expect(moveTo).toHaveBeenCalledWith("bot", "t", { instanceId: "a", model: "mine" }, on("b"));
    expect(note).toHaveBeenCalledTimes(1);
    expect(note).toHaveBeenCalledWith("t", "Beta has more usage left, so this conversation moved from Alpha to Beta.");
  });

  it("stays when the current member is high enough", () => {
    const { instance, moveTo, note } = setup({ usage: { a: 95, b: 96, c: 96 } });
    expect(instance.place("bot", "t")).toBe(false);
    expect(moveTo).not.toHaveBeenCalled();
    expect(note).not.toHaveBeenCalled();
  });

  it("neither notes nor reports a move that did not happen", () => {
    const { instance, note } = setup({ moveOk: false });
    expect(instance.place("bot", "t")).toBe(false);
    expect(note).not.toHaveBeenCalled();
  });

  it("skips members that cannot run", () => {
    const { instance, moveTo } = setup({ blocked: ["b"] });
    instance.place("bot", "t");
    expect(moveTo).toHaveBeenCalledWith("bot", "t", expect.anything(), on("c"));
  });

  it("never picks a hidden member", () => {
    const order = setup({ pool: { mode: "inOrder" }, hidden: ["a"], thread: { instanceId: "b", model: "mine" } });
    expect(order.instance.place("bot", "t")).toBe(false);
    expect(order.moveTo).not.toHaveBeenCalled();
    const even = setup({ hidden: ["b"], usage: { a: 20, b: 100, c: 60 } });
    even.instance.place("bot", "t");
    expect(even.moveTo).not.toHaveBeenCalledWith("bot", "t", expect.anything(), on("b"));
  });

  it("moves a conversation off a hidden current member and says why", () => {
    const { instance, moveTo, note } = setup({ pool: { mode: "inOrder" }, hidden: ["a"], thread: { instanceId: "a", model: "mine" } });
    expect(instance.place("bot", "t")).toBe(true);
    expect(moveTo).toHaveBeenCalledWith("bot", "t", { instanceId: "a", model: "mine" }, on("b"));
    expect(note).toHaveBeenCalledWith("t", "Alpha can't take this turn, so this conversation moved to Beta.");
  });

  it("keeps a conversation on its hidden member when no other member can run", () => {
    const { instance, moveTo } = setup({ pool: { mode: "inOrder" }, hidden: ["a"], blocked: ["b", "c"], thread: { instanceId: "a", model: "mine" } });
    expect(instance.place("bot", "t")).toBe(false);
    expect(moveTo).not.toHaveBeenCalled();
  });

  it("says why for each kind of move", () => {
    const order = setup({ pool: { mode: "inOrder" }, thread: { instanceId: "b", model: "mine" } });
    order.instance.place("bot", "t");
    expect(order.note).toHaveBeenCalledWith("t", "Alpha comes first in the AI pool, so this conversation moved from Beta to Alpha.");
    const cannot = setup({ pool: { mode: "inOrder" }, blocked: ["a"], thread: { instanceId: "a", model: "mine" } });
    cannot.instance.place("bot", "t");
    expect(cannot.note).toHaveBeenCalledWith("t", "Alpha can't take this turn, so this conversation moved to Beta.");
    const low = setup({ usage: { a: 0, b: null, c: null } });
    low.instance.place("bot", "t");
    expect(low.note).toHaveBeenCalledWith("t", "Alpha is low on usage, so this conversation moved to Beta.");
    const inOrderLow = setup({ pool: { mode: "inOrder", floor: 10 }, usage: { a: 5, b: 100, c: 100 } });
    inOrderLow.instance.place("bot", "t");
    expect(inOrderLow.note).toHaveBeenCalledWith("t", "Alpha is low on usage, so this conversation moved to Beta.");
    const payPerUse = setup({ paid: ["a"], usage: { a: null, b: 80, c: 60 } });
    payPerUse.instance.place("bot", "t");
    expect(payPerUse.note).toHaveBeenCalledWith("t", "Alpha is pay-per-use, so this conversation moved to Beta.");
  });
});

describe("AI pool records", () => {
  it("leaves a conversation alone whose model is not the bot's own and that the pool never placed", () => {
    const { instance, moveTo } = setup({ thread: { instanceId: "a", model: "picked" }, bot: { instanceId: "a", model: "mine" } });
    expect(instance.place("bot", "t")).toBe(false);
    expect(moveTo).not.toHaveBeenCalled();
  });

  it("keeps placing a conversation it moved, even though its model is not the bot's own", () => {
    const { instance, moveTo, state } = setup();
    expect(instance.place("bot", "t")).toBe(true);
    state.usage = { a: 20, b: 10, c: 60 };
    expect(instance.place("bot", "t")).toBe(true);
    expect(moveTo).toHaveBeenLastCalledWith("bot", "t", on("b"), on("c"));
  });

  it("drops a conversation that something else moved, and does not place it that turn", () => {
    const { instance, moveTo, state } = setup();
    instance.place("bot", "t");
    state.thread = on("c");
    expect(instance.place("bot", "t")).toBe(false);
    expect(moveTo).toHaveBeenCalledTimes(1);
    state.thread = { instanceId: "a", model: "mine" };
    expect(instance.place("bot", "t")).toBe(true);
  });

  it("lets a conversation's level rise once the window of the member it was written for has ended", () => {
    const clock = { at: NOW };
    const { instance, moveTo, state } = setup({ usage: { a: 55, b: 52, c: 40 }, resets: { a: NOW + 1000, b: NOW + 1000, c: NOW + 1000 }, now: () => clock.at });
    expect(instance.place("bot", "t")).toBe(false);
    state.usage = { a: 55, b: 100, c: 100 };
    expect(instance.place("bot", "t"), "the conversation keeps its level 50").toBe(false);
    clock.at = NOW + WARM_MS;
    state.resets = { a: clock.at + 9000, b: clock.at + 9000, c: clock.at + 9000 };
    expect(instance.place("bot", "t"), "the level may rise again").toBe(true);
    expect(moveTo).toHaveBeenCalledWith("bot", "t", expect.anything(), on("b"));
  });

  it("keeps records across a restart", () => {
    const file = fileIn();
    const clock = { at: NOW };
    const first = setup({ file, now: () => clock.at });
    first.instance.place("bot", "t");
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, { instanceId: string; model: string; level: number; until: number | null; at: number }>;
    expect(saved.t).toEqual({ instanceId: "b", model: "b-model", level: 70, until: null, at: NOW });
    clock.at += WARM_MS;
    const second = first.make();
    first.state.usage = { a: 20, b: 20, c: 60 };
    expect(second.place("bot", "t"), "the record says the pool placed it").toBe(true);
    expect(first.moveTo).toHaveBeenLastCalledWith("bot", "t", on("b"), on("c"));
  });

  it("starts empty from a missing or bad file", () => {
    const file = fileIn();
    writeFileSync(file, "{not json");
    expect(setup({ file }).instance.place("bot", "t")).toBe(true);
    expect(setup({ file: join(file, "nope", "x.json") }).instance.place("bot", "t")).toBe(true);
  });

  it("keeps at most 2000 records and drops the oldest", () => {
    const file = fileIn();
    const { instance } = setup({ file, pool: { mode: "inOrder" } });
    for (let i = 0; i < 2002; i++) instance.place("bot", `t${i}`);
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(Object.keys(saved)).toHaveLength(2000);
    expect(saved.t0).toBeUndefined();
    expect(saved.t2001).toBeDefined();
  }, 60_000);
});

describe("AI pool levels and models", () => {
  it("does not pin a conversation that was placed with no level of its own", () => {
    const clock = { at: NOW };
    const { instance, moveTo, state, pool } = setup({ pool: { mode: "inOrder", floor: 10, members: [on("a"), on("b")] }, usage: { a: 100, b: 100 }, now: () => clock.at });
    expect(instance.place("bot", "t")).toBe(false);
    clock.at += WARM_MS;
    pool!.mode = "even";
    state.usage = { a: 20, b: 100 };
    expect(instance.place("bot", "t")).toBe(true);
    expect(moveTo).toHaveBeenCalledWith("bot", "t", expect.anything(), on("b"));
  });

  it("keeps the model the person chose inside the same AI, and drops the record", () => {
    const file = fileIn();
    const { instance, moveTo, state } = setup({ file, usage: { a: 95, b: 96, c: 96 } });
    expect(instance.place("bot", "t")).toBe(false);
    expect(JSON.parse(readFileSync(file, "utf8")).t).toMatchObject({ instanceId: "a", model: "mine" });
    state.thread = { instanceId: "a", model: "sonnet" };
    state.usage = { a: 20, b: 80, c: 60 };
    expect(instance.place("bot", "t")).toBe(false);
    expect(moveTo).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(file, "utf8")).t).toBeUndefined();
  });

  it("drops a saved record that has no model", () => {
    const file = fileIn();
    writeFileSync(file, JSON.stringify({ t: { instanceId: "b", level: 70, until: null } }));
    const { instance, moveTo } = setup({ file, thread: on("b"), bot: { instanceId: "a", model: "mine" } });
    expect(instance.place("bot", "t")).toBe(false);
    expect(moveTo).not.toHaveBeenCalled();
  });

  it("does not evict a conversation that is placed again", () => {
    const file = fileIn();
    const { instance } = setup({ file, maxTracked: 3, pool: { mode: "inOrder" } });
    for (const id of ["t1", "t2", "t3", "t1", "t4"]) instance.place("bot", id);
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8"))).sort()).toEqual(["t1", "t3", "t4"]);
  });
});

describe("AI pool, balanced", () => {
  const HOUR = 60 * 60_000;

  it("uses up what resets soon before it is lost, and says so", () => {
    const { instance, moveTo, note } = setup({ usage: { a: 90, b: 60, c: 80 }, resets: { a: NOW + 100 * HOUR, b: NOW + 2 * HOUR, c: NOW + 100 * HOUR } });
    expect(instance.place("bot", "t")).toBe(true);
    expect(moveTo).toHaveBeenCalledWith("bot", "t", expect.anything(), on("b"));
    expect(note).toHaveBeenCalledWith("t", "Beta's unused usage resets sooner, so this conversation moved from Alpha to Beta to use it first.");
  });

  it("leaves out an AI that is nearly used up, however soon it resets", () => {
    const { instance } = setup({ usage: { a: 90, b: 10, c: 80 }, resets: { a: NOW + 100 * HOUR, b: NOW + HOUR, c: NOW + 100 * HOUR } });
    expect(instance.place("bot", "t")).toBe(false);
  });

  it("keeps a conversation in use on its AI through its steps, until that AI is nearly used up", () => {
    const clock = { at: NOW };
    const { instance, moveTo, state } = setup({ usage: { a: 95, b: 90, c: 90 }, now: () => clock.at });
    for (let left = 95; left > 10; left -= 5) {
      state.usage.a = left;
      clock.at += 5 * 60_000;
      expect(instance.place("bot", "t"), `${left}% left`).toBe(false);
    }
    state.usage.a = 10;
    expect(instance.place("bot", "t")).toBe(true);
    expect(moveTo).toHaveBeenCalledTimes(1);
  });

  it("moves a conversation that was quiet for an hour once its AI dropped a step", () => {
    const clock = { at: NOW };
    const { instance, state } = setup({ usage: { a: 95, b: 94, c: 90 }, now: () => clock.at });
    expect(instance.place("bot", "t")).toBe(false);
    state.usage.a = 60;
    clock.at += WARM_MS;
    expect(instance.place("bot", "t")).toBe(true);
  });

  it("spreads conversations that start together over the AIs", () => {
    const threads = new Map<string, ModelSelection>();
    const notes: string[] = [];
    const clock = { at: NOW };
    const pool = createAiPool({
      config: () => ({ enabled: true, mode: "even", members: [on("a"), on("b"), on("c")] }),
      threadModel: (_bot, thread) => threads.get(thread) ?? on("a"), threadMark: () => undefined, markThread: () => {}, botModel: () => on("a"),
      reading: () => ({ remaining: 80, resetsAt: null }), paid: () => false, canRun: () => true,
      moveTo: (_bot, thread, _from, to) => { threads.set(thread, to); return true; },
      note: (_thread, line) => { notes.push(line); }, engineName: (id) => NAMES[id]!, now: () => clock.at,
    });
    for (let i = 0; i < 30; i++) pool.place("bot", `t${i}`);
    const count = (id: string) => [...Array(30).keys()].filter((i) => (threads.get(`t${i}`) ?? on("a")).instanceId === id).length;
    expect(Math.max(count("a"), count("b"), count("c")), "one AI no longer takes them all").toBeLessThanOrEqual(12);
    expect(notes[0]).toBe("Other conversations are using Alpha, so this conversation moved to Beta.");
    clock.at += IN_USE_MS;
    expect(pool.place("bot", "later"), "those conversations are no longer in use").toBe(false);
  });
});

describe("AI pool backups", () => {
  it("lists the other members in order", () => {
    expect(setup().instance.backupsFor(on("b"))).toEqual([on("a"), on("c")]);
  });
  it("lists plans before pay-per-use keys", () => {
    expect(setup({ paid: ["a"] }).instance.backupsFor(on("b"))).toEqual([on("c"), on("a")]);
  });
  it("leaves out hidden members", () => {
    expect(setup({ hidden: ["a"] }).instance.backupsFor(on("b"))).toEqual([on("c")]);
  });
  it("lists none when the pool is off or the AI is not a member", () => {
    expect(setup({ pool: { enabled: false } }).instance.backupsFor(on("a"))).toEqual([]);
    expect(setup().instance.backupsFor(on("zzz"))).toEqual([]);
  });
});

describe("AI pool marks", () => {
  it("never moves a pinned conversation and drops its record", () => {
    const file = fileIn();
    const first = setup({ file });
    first.instance.place("bot", "t");
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")))).toEqual(["t"]);
    const { instance, moveTo } = setup({ file, mark: "pinned", thread: { instanceId: "b", model: "b-model" } });
    expect(instance.place("bot", "t")).toBe(false);
    expect(moveTo).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({});
  });

  it("places an auto conversation although its model differs from the bot's", () => {
    const { instance, moveTo, markThread } = setup({ mark: "auto", thread: { instanceId: "a", model: "picked" }, bot: { instanceId: "a", model: "mine" } });
    expect(instance.place("bot", "t")).toBe(true);
    expect(moveTo).toHaveBeenCalledWith("bot", "t", { instanceId: "a", model: "picked" }, on("b"));
    expect(markThread).toHaveBeenCalledWith("bot", "t", "auto");
  });

  it("does not mark a conversation that stayed", () => {
    const { instance, markThread } = setup({ usage: { a: 95, b: 96, c: 96 } });
    expect(instance.place("bot", "t")).toBe(false);
    expect(markThread).not.toHaveBeenCalled();
  });
});

describe("AI pool turns mode", () => {
  const fresh = (file?: string) => setup({ pool: { mode: "turns" }, usage: { a: 80, b: 80, c: 80 }, ...(file ? { file } : {}) });
  const rotate = (made: ReturnType<typeof setup>, threads: string[]) => threads.map((thread) => {
    made.state.thread = { instanceId: "a", model: "mine" };
    made.instance.place("bot", thread);
    return made.state.thread.instanceId;
  });

  it("gives three new conversations to a, b, c in turn", () => {
    expect(rotate(fresh(), ["t1", "t2", "t3", "t4"])).toEqual(["a", "b", "c", "a"]);
  });

  it("says that the AI is next in turn", () => {
    const made = fresh();
    rotate(made, ["t1", "t2"]);
    expect(made.note).toHaveBeenLastCalledWith("t2", "Beta is next in turn, so this conversation moved from Alpha to Beta.");
  });

  it("restores the cursor from the file after a restart", () => {
    const file = fileIn();
    const before = fresh(file);
    expect(rotate(before, ["t1", "t2"])).toEqual(["a", "b"]);
    const after = fresh(file);
    expect(rotate(after, ["t3"])).toEqual(["c"]);
  });
});

import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import { Store } from "../store.ts";
import { manyThreads } from "../testing/many-threads.ts";
import { createThreadCapacity } from "./thread-capacity.ts";

function fixture({ limit = 1, starter = false } = {}) {
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const bot = store.createBot({ name: "Postie" });
  const main = bot.threadId;
  const claims = new Map<string, unknown>();
  const requests = new Map<string, { kind?: string }>();
  const lane = new Set<string>();
  const state = { groupTurn: false };
  const capacity = createThreadCapacity({
    store, claims, requests, cfg: { threads: { maxConcurrentPerBot: limit } },
    laneOwned: (threadId) => lane.has(threadId), mainThread: () => main, starter: () => starter, groupTurn: () => state.groupTurn,
  });
  const thread = () => store.createTask(bot.id, "Side work", false)!.threadId;
  const work = (threadId = thread()) => { store.setTaskActivity(bot.id, threadId, "working"); return threadId; };
  return { store, bot, main, claims, requests, lane, state, thread, work, ...capacity };
}

describe("a bot's thread capacity (server/host/thread-capacity.ts)", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  it("reads each thread of the bot once per check, however many there are", () => {
    const { store, bot, botAtThreadCapacity } = fixture();
    const threads = manyThreads(store, bot.id, 3_000);
    expect(botAtThreadCapacity(bot.id)).toBe(false);
    expect(threads.lookups()).toBeLessThanOrEqual(3_000);
  });

  it("sees the same live record in the list as by the thread's id, past a trashed one", () => {
    const { store, bot, main, thread } = fixture();
    const other = thread();
    const record = store.taskByThread(bot.id, other)!;
    store.bot(bot.id)!.tasks!.unshift({ ...record, trashedAt: 1, busy: true });
    expect(store.tasks(bot.id).map((task) => task.threadId).sort()).toEqual([main, other].sort());
    for (const task of store.tasks(bot.id)) expect(store.taskByThread(bot.id, task.threadId)).toBe(task);
  });

  it("a claimed dispatch holds its slot after an early completion cleared the thread's busy flag", () => {
    const { store, bot, claims, work, botAtThreadCapacity, unattendedDispatchState } = fixture();
    const claimed = work();
    claims.set(claimed, {});
    store.setTaskActivity(bot.id, claimed, "idle");
    expect(store.taskByThread(bot.id, claimed)?.busy).toBe(false);
    expect(botAtThreadCapacity(bot.id)).toBe(true);
    expect(unattendedDispatchState(bot.id)).toBe("busy");
    claims.delete(claimed);
    expect(botAtThreadCapacity(bot.id)).toBe(false);
    expect(unattendedDispatchState(bot.id)).toBe("ready");
  });

  it("the person's main chat is never at capacity, while another chat of theirs is", () => {
    const { bot, main, thread, work, botAtThreadCapacity } = fixture({ limit: 2 });
    work();
    expect(botAtThreadCapacity(bot.id, thread())).toBe(false);
    work();
    expect(botAtThreadCapacity(bot.id, thread())).toBe(true);
    expect(botAtThreadCapacity(bot.id, main)).toBe(false);
  });

  it("a burst's lane takes no slot, nor does a hand-off from the person on a one-thread plan", () => {
    const burst = fixture();
    const part = burst.work();
    expect(burst.botAtThreadCapacity(burst.bot.id, part)).toBe(true);
    burst.lane.add(part);
    expect(burst.botAtThreadCapacity(burst.bot.id, part)).toBe(false);
    expect(burst.botAtThreadCapacity(burst.bot.id)).toBe(false);

    const plan = fixture({ limit: 8, starter: true });
    plan.requests.set(plan.work(), { kind: "handoff" });
    expect(plan.botAtThreadCapacity(plan.bot.id)).toBe(false);
    plan.work();
    expect(plan.botAtThreadCapacity(plan.bot.id)).toBe(true);
    expect(plan.botAtThreadCapacity(plan.bot.id, undefined, true)).toBe(false);
  });

  it("automation finds a deleted bot and a stand-in missing, and a bot in a room turn busy", () => {
    const { store, bot, state, botMissing, unattendedDispatchState } = fixture();
    expect([botMissing(bot.id), unattendedDispatchState(bot.id)]).toEqual([false, "ready"]);
    state.groupTurn = true;
    expect([botMissing(bot.id), unattendedDispatchState(bot.id)]).toEqual([false, "busy"]);
    store.standIns.set("away", { ...bot, id: "away", home: { place: "0a1b2c3d", placeName: "My Cloud", botId: "there" } });
    for (const id of ["away", "deleted"]) expect([botMissing(id), unattendedDispatchState(id)], id).toEqual([true, "missing"]);
  });
});

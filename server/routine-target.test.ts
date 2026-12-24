import { rmSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { createThreadCapacity } from "./host/thread-capacity.ts";
import { targetMissing } from "./routine-target.ts";
import { RoutineManager } from "./routines.ts";
import { Store } from "./store.ts";
import { manyThreads } from "./testing/many-threads.ts";

const START = Date.UTC(2026, 9, 24, 9, 0);
const HOUR = 60 * 60_000;

function fixture() {
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const capacity = createThreadCapacity({
    store, claims: new Map(), requests: new Map(), cfg: { threads: { maxConcurrentPerBot: 1 } },
    laneOwned: () => false, mainThread: () => undefined, starter: () => false, groupTurn: () => false,
  });
  const clock = { now: START };
  const started: string[] = [];
  let asked = 0;
  const manager = new RoutineManager({
    file: join(DATA_DIR, "routines.json"), now: () => clock.now,
    botState: (botId) => { asked += 1; return capacity.unattendedDispatchState(botId); },
    botMissing: (botId) => { asked += 1; return capacity.botMissing(botId); },
    createTask: (botId) => ({ threadId: `run-of-${botId}` }), startTurn: async (botId) => { started.push(botId); },
  });
  const routine = (botId: string, name = "Hourly look") => manager.create({ name, prompt: "Look at the list", botId, schedule: { type: "interval", everyMinutes: 60, anchorAt: START + HOUR } });
  return { store, manager, routine, clock, started, asked: () => asked };
}

describe("the scheduler and a routine's target", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  it("looks at no thread of the bots to find what is due", async () => {
    const { store, manager, routine, asked } = fixture();
    const bot = store.createBot({ name: "Postie" });
    for (let index = 0; index < 60; index += 1) routine(bot.id, `Look ${index}`);
    const threads = manyThreads(store, bot.id, 3_000);
    const before = asked();
    manager.start();
    try {
      // Twice in the pass over what is due, once for the time of the next pass.
      await vi.waitFor(() => expect(asked() - before).toBeGreaterThanOrEqual(3 * 60));
      expect(manager.nextDueAt()).toBe(START + HOUR);
      expect(threads.lookups()).toBe(0);
    } finally {
      manager.stop();
    }
  });

  it("skips a due routine whose bot is gone or a stand-in, and starts the one whose bot is here", async () => {
    const { store, manager, routine, clock, started } = fixture();
    const [gone, away, here] = ["Gone", "Away", "Here"].map((name) => store.createBot({ name }));
    for (const bot of [gone!, away!, here!]) routine(bot.id);
    store.bots = store.bots.filter((bot) => bot === here);
    store.standIns.set(away!.id, { ...away!, home: { place: "0a1b2c3d", placeName: "My Cloud", botId: "there" } });
    clock.now = START + HOUR;
    await manager.tick();
    expect(started).toEqual([here!.id]);
    expect(manager.listRuns().map((run) => run.botId)).toEqual([here!.id]);
  });

  it("queues a due run while its bot has no free slot, and starts it once one is free", async () => {
    const { store, manager, routine, clock, started } = fixture();
    const bot = store.createBot({ name: "Postie" });
    routine(bot.id);
    store.setTaskActivity(bot.id, bot.threadId, "working");
    clock.now = START + HOUR;
    await manager.tick();
    expect(started).toEqual([]);
    expect(manager.listRuns()).toMatchObject([{ status: "queued", deferredAt: clock.now }]);
    store.setTaskActivity(bot.id, bot.threadId, "idle");
    await manager.tick();
    expect(started).toEqual([bot.id]);
  });
});

describe("targetMissing", () => {
  const options = (overrides: Partial<Parameters<typeof targetMissing>[0]> = {}) =>
    ({ botState: vi.fn(() => "ready" as const), botMissing: vi.fn(() => true), goalState: vi.fn(() => "busy" as const), ...overrides });

  it("asks a room about its goal, and the bot about its own goal", () => {
    const room = options();
    expect(targetMissing(room, { target: "room-goal", groupId: "room", botId: "bot" })).toBe(false);
    expect(room.goalState).toHaveBeenCalledWith("room", "bot");
    expect(room.botMissing).not.toHaveBeenCalled();
    const own = options();
    expect(targetMissing(own, { target: "room-goal", botId: "bot" })).toBe(true);
    expect(own.goalState).not.toHaveBeenCalled();
  });

  it("finds every goal missing where goals cannot run", () => {
    expect(targetMissing(options({ goalState: undefined, botMissing: () => false }), { target: "room-goal", botId: "bot" })).toBe(true);
  });
});

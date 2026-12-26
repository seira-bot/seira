import { describe, expect, it, vi } from "vitest";

import { createPauseStop, leftoversOf, type PauseStopDeps } from "./pause-stop.ts";

function world(over: Partial<PauseStopDeps> = {}) {
  const deps = {
    stopGroups: vi.fn(), threads: (botId: string) => [`${botId}-1`, `${botId}-2`], working: (_botId: string, threadId: string) => threadId.endsWith("-1"),
    stopThread: vi.fn(async () => {}), stopLeftovers: vi.fn(async () => {}), rooms: () => [] as string[], stopRoom: vi.fn(async () => {}), log: vi.fn(), ...over,
  };
  return { deps, stop: createPauseStop(deps) };
}
const failing = (stuck: string) => vi.fn(async (...ids: [string, string]) => { if (ids.includes(stuck)) throw new Error("no answer"); });

describe("stopping what paused bots do", () => {
  it("stops only conversations that are working", async () => {
    const stopThread = failing("nobody"), stopGroups = vi.fn();
    const { stop } = world({ stopThread, stopGroups });
    expect(await stop(["ada", "bo"])).toEqual({ stopped: 2, mayStillRun: 0 });
    expect(stopThread.mock.calls).toEqual([["ada", "ada-1"], ["bo", "bo-1"]]);
    expect(stopGroups.mock.calls).toEqual([["ada"], ["bo"]]);
  });

  it("tries every bot after one fails, and counts the one that may still work", async () => {
    const stopThread = failing("ada");
    const { deps, stop } = world({ stopThread });
    expect(await stop(["ada", "bo", "cy"])).toEqual({ stopped: 2, mayStillRun: 1 });
    expect(stopThread).toHaveBeenCalledTimes(3);
    expect(deps.log).toHaveBeenCalledExactlyOnceWith("ada", new Error("no answer"));
  });

  it("counts a bot once, however many of its stops fail, and still tries its rooms", async () => {
    const stopRoom = failing("r1");
    const { stop } = world({ working: () => true, stopThread: failing("ada"), rooms: () => ["r1", "r2"], stopRoom });
    expect(await stop(["ada"])).toEqual({ stopped: 1, mayStillRun: 1 });
    expect(stopRoom.mock.calls).toEqual([["r1", "ada"], ["r2", "ada"]]);
  });

  it("tries again to end what an earlier turn left running, and counts the bot until that ends", async () => {
    const stopThread = vi.fn(async () => {});
    const stopLeftovers = vi.fn(async (botId: string) => { if (botId === "ada") throw new Error("still there"); });
    const { deps, stop } = world({ working: () => false, stopThread, stopLeftovers });
    expect(await stop(["ada", "bo"])).toEqual({ stopped: 0, mayStillRun: 1 });
    expect(stopLeftovers.mock.calls).toEqual([["ada"], ["bo"]]);
    expect(stopThread).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledExactlyOnceWith("ada", new Error("still there"));
    stopLeftovers.mockImplementation(async () => { throw new Error("still there"); });
    expect(await stop(["ada", "bo"])).toEqual({ stopped: 0, mayStillRun: 2 });
    stopLeftovers.mockImplementation(async () => {});
    expect(await stop(["ada", "bo"])).toEqual({ stopped: 0, mayStillRun: 0 });
  });

  it("counts a bot whose helper groups could not be ended, and still stops its conversations", async () => {
    const { stop } = world({ stopGroups: () => { throw new Error("no answer"); } });
    expect(await stop(["ada"])).toEqual({ stopped: 1, mayStillRun: 1 });
  });
});

it("asks every engine for what a bot's turns left running, and fails while one may still run", async () => {
  const codex = vi.fn(async (_botId: string) => false), other = vi.fn(async (_botId: string) => true);
  const end = leftoversOf(() => [{ adapter: { stopLeftovers: other } }, { adapter: {} }, { adapter: { stopLeftovers: codex } }]);
  await expect(end("ada")).rejects.toThrow("may still be working");
  expect([codex.mock.calls, other.mock.calls]).toEqual([[["ada"]], [["ada"]]]);
  codex.mockResolvedValue(true);
  await expect(end("ada")).resolves.toBeUndefined();
});

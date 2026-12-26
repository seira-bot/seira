// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/state/api", () => ({ api: vi.fn() }));
import {
  WAKE_KEY, WAKE_WINDOW_MS, cancelWait, getPowerToast, getPowerVisor, getPowerWait, pauseEveryBot, playWake, rememberWake, requestPower, resetPowerForTest, runRestart, runShutDown,
  PowerProblem, notePaused, runWaiting, savePause, showToast, takeWake, workingBotCount, type PowerDeps,
} from "./power";

const NEVER = new Promise<void>(() => {});
const flags = () => [...getPowerVisor().flags];

function deps(extra: Partial<PowerDeps> = {}): Required<PowerDeps> & { seen: string[][] } {
  const seen: string[][] = [];
  const snap = () => seen.push([getPowerVisor().kind ?? "none", ...flags()]);
  return {
    relaunch: () => { snap(); return NEVER; },
    install: () => { snap(); return NEVER; },
    quit: () => { snap(); return NEVER; },
    reduced: () => false,
    sleep: (ms) => (ms >= 15_000 ? NEVER : Promise.resolve()),
    now: () => 1_000_000,
    seen,
    ...extra,
  } as Required<PowerDeps> & { seen: string[][] };
}

beforeEach(() => {
  localStorage.clear();
  resetPowerForTest();
});
afterEach(() => {
  resetPowerForTest();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("working bots", () => {
  it("counts a bot that works, or is busy and not waiting on the person", () => {
    expect(workingBotCount([{ activity: "working" }, { busy: true }, { busy: true, activity: "waiting-on-you" }, { activity: "idle" }, {}])).toBe(2);
    expect(workingBotCount(undefined)).toBe(0);
  });
});

describe("the wake marker", () => {
  it("is read once, and only within two minutes", () => {
    rememberWake({ kind: "update", version: "0.1.191", at: 1000 });
    expect(takeWake(1000 + WAKE_WINDOW_MS)).toEqual({ kind: "update", version: "0.1.191", at: 1000 });
    expect(localStorage.getItem(WAKE_KEY)).toBeNull();
    rememberWake({ kind: "restart", at: 1000 });
    expect(takeWake(1000 + WAKE_WINDOW_MS + 1)).toBeNull();
    expect(takeWake(1000)).toBeNull();
  });

  it("ignores a damaged marker and blocked storage", () => {
    localStorage.setItem(WAKE_KEY, "{nope");
    expect(takeWake()).toBeNull();
    localStorage.setItem(WAKE_KEY, JSON.stringify({ kind: "shutdown", at: Date.now() }));
    expect(takeWake()).toBeNull();
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => { throw new Error("blocked"); } });
    expect(() => rememberWake({ kind: "restart", at: 1 })).not.toThrow();
    expect(takeWake()).toBeNull();
  });
});

describe("restart", () => {
  it("shows the visor with the restart text, then calls the desktop restart", async () => {
    const d = deps();
    void runRestart(null, d);
    await vi.waitFor(() => expect(d.seen).toHaveLength(1));
    expect(d.seen[0]).toEqual(expect.arrayContaining(["restart", "closed", "glint", "eyes", "shut", "text", "breathing"]));
    expect(JSON.parse(localStorage.getItem(WAKE_KEY)!)).toMatchObject({ kind: "restart", at: 1_000_000 });
  });

  it("installs the update instead, and remembers its version", async () => {
    const relaunch = vi.fn();
    const d = deps({ relaunch });
    void runRestart({ version: "0.1.191" }, d);
    await vi.waitFor(() => expect(d.seen).toHaveLength(1));
    expect(relaunch).not.toHaveBeenCalled();
    expect(d.seen[0]![0]).toBe("update");
    expect(getPowerVisor().version).toBe("0.1.191");
    expect(JSON.parse(localStorage.getItem(WAKE_KEY)!)).toMatchObject({ kind: "update", version: "0.1.191" });
  });

  it("opens the lids again and forgets the marker when the desktop refuses", async () => {
    await runRestart(null, deps({ relaunch: () => Promise.reject(new Error("no")) }));
    expect(getPowerVisor().kind).toBeNull();
    expect(localStorage.getItem(WAKE_KEY)).toBeNull();
  });

  it("uses one fade with still eyes under reduced motion", async () => {
    const d = deps({ reduced: () => true });
    void runRestart(null, d);
    await vi.waitFor(() => expect(d.seen).toHaveLength(1));
    expect(d.seen[0]).toEqual(expect.arrayContaining(["reduced", "closed", "eyes", "text"]));
    expect(d.seen[0]).not.toContain("shut");
  });
});

describe("shut down", () => {
  it("shows the visor with the shut down text, then calls the desktop quit", async () => {
    const d = deps();
    void runShutDown(d);
    await vi.waitFor(() => expect(d.seen).toHaveLength(1));
    expect(d.seen[0]).toEqual(expect.arrayContaining(["shutdown", "closed", "shut", "merge", "out"]));
    expect(localStorage.getItem(WAKE_KEY)).toBeNull();
  });

  it("opens the lids again when the desktop refuses to quit", async () => {
    await runShutDown(deps({ quit: () => Promise.reject(new Error("no")) }));
    expect(getPowerVisor().kind).toBeNull();
  });
});

describe("waiting for working bots", () => {
  it("waits while a bot works, runs when the person says now, and can be cancelled", async () => {
    const d = deps();
    expect(requestPower("restart", { update: null, working: 2, deps: d })).toBe("waiting");
    expect(requestPower("shutdown", { update: null, working: 0, deps: d })).toBe("waiting");
    expect(getPowerVisor().kind).toBeNull();
    expect(getPowerWait()).toMatchObject({ kind: "restart" });
    cancelWait();
    expect(getPowerWait()).toBeNull();
    expect(requestPower("restart", { update: null, working: 1, deps: d })).toBe("waiting");
    runWaiting(d);
    expect(getPowerVisor().kind).toBe("restart");
  });

  it("runs at once when no bot works", () => {
    expect(requestPower("shutdown", { update: null, working: 0, deps: deps() })).toBe("running");
    expect(getPowerVisor().kind).toBe("shutdown");
  });
});

describe("the wake after a restart", () => {
  it("opens the lids and says the app restarted", async () => {
    rememberWake({ kind: "restart", at: 1_000_000 - 5_000 });
    expect(await playWake(deps())).toBe(true);
    expect(getPowerVisor().kind).toBeNull();
    expect(getPowerToast()).toMatchObject({ text: expect.stringContaining("restarted"), ok: true });
  });

  it("names the version after an update", async () => {
    rememberWake({ kind: "update", version: "0.1.191", at: 1_000_000 });
    await playWake(deps());
    expect(getPowerToast()?.text).toContain("0.1.191");
  });

  it("does nothing without a recent marker", async () => {
    expect(await playWake(deps())).toBe(false);
    expect(getPowerToast()).toBeNull();
    rememberWake({ kind: "restart", at: 1_000_000 - WAKE_WINDOW_MS - 1 });
    expect(await playWake(deps())).toBe(false);
    expect(getPowerVisor().kind).toBeNull();
  });
});

describe("pausing every bot", () => {
  it("pauses, and the toast offers Undo", async () => {
    const set = vi.fn(async () => ({ stopped: 0 }));
    expect(await pauseEveryBot(true, { set })).toBe(true);
    expect(set).toHaveBeenCalledWith(true);
    const toast = getPowerToast()!;
    expect(toast.actions.map((a) => a.label)).toEqual(["Undo"]);
    toast.actions[0]!.run();
    await vi.waitFor(() => expect(set).toHaveBeenLastCalledWith(false));
  });

  it("says when some work may still be running, and tries again until it stops", async () => {
    const set = vi.fn(async () => ({ stopped: 1, mayStillRun: 0 })).mockResolvedValueOnce({ stopped: 1, mayStillRun: 1 });
    expect(await pauseEveryBot(true, { set })).toBe(true);
    const toast = getPowerToast()!;
    expect(toast.text).toBe("Paused. Some work may still be running.");
    expect(toast.actions.map((a) => a.label)).toEqual(["Try again", "Undo"]);
    toast.actions[0]!.run();
    await vi.waitFor(() => expect(getPowerToast()!.actions.map((a) => a.label)).toEqual(["Undo"]));
    expect(set.mock.calls).toEqual([[true], [true]]);
  });

  it("reports a failure and shows no toast", async () => {
    const onError = vi.fn();
    expect(await pauseEveryBot(true, { set: async () => { throw new Error("offline"); }, onError })).toBe(false);
    expect(onError).toHaveBeenCalledWith("offline");
    expect(getPowerToast()).toBeNull();
  });
});

describe("a pause that was resumed", () => {
  const ada = { kind: "bot", id: "ada" } as const, sales = { kind: "department", id: "Sales" } as const;
  const stuck = async () => ({ stopped: 0, mayStillRun: 1 });
  const answer = () => { let give!: (result: { stopped: number; mayStillRun: number }) => void; return { send: () => new Promise<{ stopped: number; mayStillRun: number }>((resolve) => { give = resolve; }), give: () => give({ stopped: 0, mayStillRun: 1 }) }; };
  const tryAgain = vi.fn();

  it.each([ada, sales, { kind: "all" } as const])("loses its message when $kind is resumed here", async (target) => {
    await savePause(target, true, { send: stuck, tryAgain });
    expect(getPowerToast()?.text).toBe("Paused. Some work may still be running.");
    await savePause(target, false, { send: async () => ({ stopped: 0 }), tryAgain });
    expect(getPowerToast()).toBeNull();
  });

  it("keeps the message when something else is resumed, or the resume fails", async () => {
    await savePause(ada, true, { send: stuck, tryAgain });
    await savePause(sales, false, { send: async () => ({ stopped: 0 }), tryAgain });
    await expect(savePause(ada, false, { send: async () => { throw new Error("offline"); }, tryAgain })).rejects.toThrow("offline");
    expect(getPowerToast()?.text).toBe("Paused. Some work may still be running.");
  });

  it("loses its message when the server says that it is resumed, whoever did it", async () => {
    notePaused({ bots: ["ada"], departments: ["Sales"] });
    await savePause(sales, true, { send: stuck, tryAgain });
    notePaused(undefined);
    notePaused({ bots: [], departments: ["Sales"] });
    expect(getPowerToast()).not.toBeNull();
    notePaused({ bots: [], departments: [] });
    expect(getPowerToast()).toBeNull();
  });

  it("hears a bot resumed elsewhere, each time", async () => {
    notePaused({ bots: [], departments: [] });
    for (let round = 0; round < 2; round++) {
      notePaused({ bots: ["ada"], departments: [] });
      const late = answer(), waiting = savePause(ada, true, { send: late.send, tryAgain });
      await savePause(ada, true, { send: stuck, tryAgain });
      notePaused({ bots: [], departments: [] });
      expect(getPowerToast()).toBeNull();
      late.give();
      await waiting;
      expect(getPowerToast()).toBeNull();
    }
  });

  it("says nothing when it answers only after the resume, here or elsewhere", async () => {
    const here = answer(), waiting = savePause(ada, true, { send: here.send, tryAgain });
    await savePause(ada, false, { send: async () => ({ stopped: 0 }), tryAgain });
    here.give();
    await waiting;
    expect(getPowerToast()).toBeNull();

    const all = answer(), every = pauseEveryBot(true, { set: all.send });
    notePaused({ bots: [], departments: [], all: true });
    notePaused({ bots: [], departments: [] });
    all.give();
    expect(await every).toBe(true);
    expect(getPowerToast()).toBeNull();

    await savePause(ada, true, { send: stuck, tryAgain });
    expect(getPowerToast()).not.toBeNull();
  });

  it("leaves a later toast in place", async () => {
    await savePause(ada, true, { send: stuck, tryAgain });
    showToast("Saved");
    await savePause(ada, false, { send: async () => ({ stopped: 0 }), tryAgain });
    expect(getPowerToast()?.text).toBe("Saved");
  });
});

describe("a server restart", () => {
  it("greets with the server text after the page reloads on a confirmed new process", async () => {
    rememberWake({ kind: "restart", place: "server", startedAt: 42, at: 1_000_000 });
    expect(await playWake(deps())).toBe(true);
    expect(getPowerToast()?.text).toBe("The server restarted");
  });

  it("says nothing when the marker has no confirmed new process", async () => {
    rememberWake({ kind: "restart", place: "server", at: 1_000_000 });
    await playWake(deps());
    expect(getPowerToast()).toBeNull();
  });

  it("leaves the marker to the server's own flow, so a reload before it confirms shows nothing", async () => {
    const relaunch = vi.fn(() => {
      expect(localStorage.getItem(WAKE_KEY)).toBeNull();
      return Promise.reject(new Error("reloaded"));
    });
    await runRestart(null, deps({ relaunch, place: "server" }));
    expect(relaunch).toHaveBeenCalledTimes(1);
    expect(await playWake(deps())).toBe(false);
  });

  it("offers to go on when the server refuses for working bots, and then asks with interrupt", async () => {
    const relaunch = vi.fn((options?: { interrupt?: boolean }) => (options?.interrupt ? NEVER : Promise.reject(new PowerProblem("A bot is still working.", [], "Restart now"))));
    await runRestart(null, deps({ relaunch, place: "server" }));
    expect(relaunch).toHaveBeenLastCalledWith({});
    expect(getPowerToast()?.actions.map((a) => a.label)).toEqual(["Restart now"]);
    getPowerToast()!.actions[0]!.run();
    await vi.waitFor(() => expect(relaunch).toHaveBeenLastCalledWith({ interrupt: true }));
  });

  it("passes interrupt when the person picks now while bots work, and not when the last bot finished", async () => {
    const relaunch = vi.fn(() => NEVER);
    requestPower("restart", { update: null, working: 1, deps: deps({ relaunch }) });
    runWaiting();
    await vi.waitFor(() => expect(relaunch).toHaveBeenLastCalledWith({}));
    resetPowerForTest();
    requestPower("restart", { update: null, working: 1, deps: deps({ relaunch }) });
    runWaiting(undefined, { interrupt: true });
    await vi.waitFor(() => expect(relaunch).toHaveBeenLastCalledWith({ interrupt: true }));
  });

  it("keeps the update text for a server update", async () => {
    rememberWake({ kind: "update", version: "1.2.3", place: "server", at: 1_000_000 });
    await playWake(deps());
    expect(getPowerToast()?.text).toBe("Updated to 1.2.3");
  });

  it("shows a problem as a toast with its actions after the visor opens again", async () => {
    const run = vi.fn();
    const relaunch = () => Promise.reject(new PowerProblem("It did not work.", [{ label: "Details", run }]));
    await runRestart(null, deps({ relaunch }));
    expect(getPowerVisor().kind).toBeNull();
    expect(getPowerToast()?.text).toBe("It did not work.");
    expect(getPowerToast()?.actions.map((a) => a.label)).toEqual(["Details"]);
    expect(localStorage.getItem(WAKE_KEY)).toBeNull();
  });

  it("shows no toast for a plain error", async () => {
    await runRestart(null, deps({ relaunch: () => Promise.reject(new Error("x")) }));
    expect(getPowerToast()).toBeNull();
  });

  it("keeps its own deps while it waits for working bots", async () => {
    const relaunch = vi.fn(() => NEVER);
    expect(requestPower("restart", { update: null, working: 1, deps: deps({ relaunch }) })).toBe("waiting");
    runWaiting();
    await vi.waitFor(() => expect(relaunch).toHaveBeenCalledTimes(1));
  });
});

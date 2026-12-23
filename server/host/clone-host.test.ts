import { beforeEach, describe, expect, it, vi } from "vitest";

const records = vi.hoisted(() => ({ processes: 0 as number | null, gone: true, swept: 0 }));
vi.mock("../engine-records.ts", () => ({
  engineProcesses: () => records.processes,
  earlierEnginesGone: () => records.gone,
  stopEarlierEngines: async () => { records.swept += 1; return records.gone; },
}));

import { type CloneHostDeps, createCloneHost } from "./clone-host.ts";

function server() {
  const state = {
    botWorks: false, roomWorks: false, runs: [] as Array<{ id: string; status: string }>, unreadable: false, read: true, ticking: false,
    handoffs: [] as Array<{ status: string }>, burstWorks: false, burstOpen: false, groupWorks: false, groupOpen: false, call: false, signIn: false, upkeep: false, machine: false, working: 0,
    whileClosing: () => {},
  };
  const closed: string[] = [];
  let hold = () => {};
  const host = createCloneHost({
    move: { working: () => state.working, whileFree: (_start: () => void, stop: () => void) => { hold = stop; } },
    registry: { instances: () => [{ instanceId: "i", adapter: { stopAll: async () => { closed.push("engines"); } } }] },
    store: { bots: [{ id: "free" }, { id: "bot" }], groups: [{ id: "free" }, { id: "room" }] },
    botWorks: (id: string) => id === "bot" && state.botWorks,
    stopBot: async () => {},
    roomWorks: (id: string) => id === "room" && state.roomWorks,
    stopRoom: async () => {},
    automations: { routines: () => state.read ? { listRuns: () => state.runs, schedulerState: () => ({ unreadable: state.unreadable }), cancelRun: async () => {} } : null },
    ticking: () => state.ticking,
    handoffs: () => state.handoffs,
    burst: { working: () => state.burstWorks, open: () => state.burstOpen },
    subagentGroups: { working: () => state.groupWorks, open: () => state.groupOpen, cut: () => { closed.push("subagent groups"); state.groupWorks = false; } },
    call: { open: () => state.call, stop: async () => {} },
    signIns: { get active() { return state.signIn; }, clearInstance: () => {} },
    upkeep: () => state.upkeep,
    backingUp: () => false,
    machineWorks: () => state.machine,
    closeHelpers: async (goOn: () => boolean) => { closed.push("helpers"); state.whileClosing(); if (!goOn()) closed.push("told to stop"); },
  } as unknown as CloneHostDeps);
  return { host, state, closed, hold: () => hold() };
}

beforeEach(() => { Object.assign(records, { processes: 0, gone: true, swept: 0 }); });

type State = ReturnType<typeof server>["state"];
const RUNNING: Array<[string, Partial<State>, Partial<typeof records>?]> = [
  ["a turn", { botWorks: true }],
  ["a room", { roomWorks: true }],
  ["a routine run", { runs: [{ id: "r", status: "running" }] }],
  ["schedules that can't be read", { unreadable: true }],
  ["routines that aren't read yet", { read: false }],
  ["a pass over the schedules", { ticking: true }],
  ["a burst", { burstWorks: true }],
  ["a subagent group's run", { groupWorks: true }],
  ["a call", { call: true }],
  ["a sign-in", { signIn: true }],
  ["upkeep", { upkeep: true }],
  ["a computer", { machine: true }],
  ["engine work", { working: 1 }],
  ["an engine process", {}, { processes: 1 }],
  ["engine processes that can't be told", {}, { processes: null }],
  ["engines from before the restart", {}, { gone: false }],
];
const WAITING: Array<[string, Partial<State>]> = [
  ["a queued run", { runs: [{ id: "r", status: "queued" }] }],
  ...["source", "queued", "running", "resume"].map((status): [string, Partial<State>] => [`a hand-off (${status})`, { handoffs: [{ status }] }]),
  ["a burst with parts to start", { burstOpen: true }],
  ["a subagent group with tasks to start", { groupOpen: true }],
];

describe("whether this server is idle", () => {
  it("is, with nothing under way", () => {
    const { host, state } = server();
    Object.assign(state, { runs: [{ id: "r", status: "completed" }], handoffs: [{ status: "done" }] });
    expect([host.drain.idle(), host.busy()]).toEqual([true, false]);
  });

  it.each(RUNNING)("isn't, with only %s", (_what, change, recorded = {}) => {
    const { host, state } = server();
    Object.assign(state, change);
    Object.assign(records, recorded);
    expect([host.drain.idle(), host.busy()]).toEqual([false, true]);
  });

  it.each(WAITING)("is busy with only %s, which a drain leaves", (_what, change) => {
    const { host, state } = server();
    Object.assign(state, change);
    expect([host.drain.idle(), host.busy()]).toEqual([true, true]);
  });
});

describe("what it closes", () => {
  it("closes the engines' sessions once this server may not work", () => {
    const { closed, hold } = server();
    expect(closed).toEqual([]);
    hold();
    expect(closed).toEqual(["engines"]);
  });

  it("closes sessions and helpers, and looks again for earlier engines, at rest", async () => {
    const { host, closed } = server();
    expect(await host.rest()).toBe(true);
    expect([closed.sort(), records.swept]).toEqual([["engines", "helpers"], 1]);
  });

  it("tells the helpers' stop once work begins, so it closes nothing that work uses", async () => {
    const { host, state, closed } = server();
    state.whileClosing = () => { state.botWorks = true; };
    expect(await host.rest()).toBe(false);
    expect(closed).toContain("told to stop");
  });

  it("cuts the runs of subagent groups in a drain", async () => {
    const { host, state, closed } = server();
    state.groupWorks = true;
    await host.drain.stop();
    expect(closed).toContain("subagent groups");
  });
});

import { describe, expect, it } from "vitest";

import type { Actor } from "./run-owner.ts";
import type { Message } from "../store.ts";
import { createPersonStop, type PersonStopDeps, type TypedStop } from "./person-stop.ts";

function world(over: { working?: string[]; asking?: boolean; threads?: string[]; routine?: boolean; stuckRoutine?: boolean; stuckTurn?: boolean; notTheirs?: string[]; ownGroups?: string[]; onlyGroups?: boolean } = {}) {
  const rows: Partial<Message>[] = [], stopped: string[] = [], groups: Array<[string, unknown]> = [], freed: string[] = [];
  const stop = createPersonStop({
    store: {
      appendMessage: (_threadId: string, row: Partial<Message>) => { rows.push(row); return row as Message; },
      bot: () => ({ name: "Ada" }), botByThread: () => undefined, groupByThread: () => undefined, taskByThread: () => undefined,
      tasks: () => (over.threads ?? ["t", "other"]).map((threadId) => ({ threadId })),
    } as unknown as PersonStopDeps["store"],
    routines: () => (over.routine ? { activeBotRunForBot: () => ({ id: "r", threadId: "t" }), cancelRun: async (_id: string, _reason?: string, notInterrupted?: (error: unknown) => void) => { if (over.stuckRoutine) notInterrupted?.(new Error("no answer")); return null; } } as never : null), handoffs: () => ({ stoppedByPerson: () => {} }) as never, interruptDirectThread: async (_botId, threadId, _cause, notInterrupted) => { stopped.push(threadId); if (over.stuckTurn) notInterrupted?.(new Error("no answer")); }, stopping: () => () => { freed.push("t"); },
    clearUnattended: () => {}, onlyGroups: () => over.onlyGroups === true, stopGroups: (threadId, by) => { groups.push([threadId, by]); return (over.ownGroups ?? []).includes(threadId); }, markStopped: () => {}, stopGoal: () => {},
    working: (_botId, threadId) => (over.working ?? []).includes(threadId), asking: () => over.asking === true, language: () => undefined,
    stopRefusal: (threadId) => ((over.notTheirs ?? []).includes(threadId) ? "not yours" : null),
  });
  const send = (text: string, input: Partial<TypedStop> = {}) => stop.stopOnTypedCommand({ botId: "b", threadId: "t", text, trigger: { kind: "user" } as TypedStop["trigger"], personPresent: true, fromApp: false, busy: false, row: {}, ...input });
  return { press: (by: Actor | "server") => stop.stopThreadForPerson("b", "t", by), pause: () => stop.stopThreadForPause("b", "t"), restart: () => stop.restartForPerson("b", "t", { kind: "user" }), send, rows, stopped, groups, freed };
}

describe("a typed stop", () => {
  it("stops the running turn at once, and is never a message to it", async () => {
    const w = world({ working: ["t"] });
    expect(await w.send("alles stoppen", { busy: true })).toMatchObject({ ok: true });
    expect(w.stopped).toEqual(["t"]);
    expect(w.rows).toEqual([expect.objectContaining({ role: "user", text: "alles stoppen" })]);
  });

  it("stops teammates working for this thread, unless the bot is waiting on the person's answer, when it may be that answer", async () => {
    const working = world({ working: ["t"] });
    expect(await working.send("stop")).toMatchObject({ ok: true });
    expect(working.stopped).toEqual(["t"]);
    const asked = world({ working: ["t"], asking: true });
    expect(await asked.send("stop")).toBeNull();
    expect(asked.stopped).toEqual([]);
  });

  it("goes to the bot as any line does when nothing is running: it may mean what the bot just set up", async () => {
    for (const text of ["stop", "cancel that", "stopp"]) {
      const w = world();
      expect(await w.send(text), text).toBeNull();
      expect(w.rows).toEqual([]);
    }
  });

  it("said to @everyone starts no engine where nothing runs, and says so", async () => {
    const w = world();
    expect(await w.send("@everyone alles stoppen")).toMatchObject({ ok: true });
    expect(w.stopped).toEqual([]);
    expect(w.rows.map((row) => row.tool?.name ?? row.text)).toEqual(["@everyone alles stoppen", "Nothing was running here, so nothing needed stopping."]);
  });

  it("said to @everyone stops all of the bot's work, in whichever thread", async () => {
    const w = world({ working: ["other"] });
    expect(await w.send("@everyone stop")).toMatchObject({ ok: true });
    expect(w.stopped).toEqual(["other"]);
    expect(w.rows).toHaveLength(1);
  });

  it("ends the groups of helper tasks of a chat, also where a routine runs", async () => {
    const w = world({ working: ["t"], routine: true });
    await w.send("stop", { by: { person: "p_ada", admin: false } });
    await w.send("stop");
    expect([w.groups, w.stopped]).toEqual([[["t", { person: "p_ada", admin: false }], ["t", { admin: false }]], []]);
  });

  it("ends the person's own groups next to a turn that is not theirs, and is refused only when it ends nothing", async () => {
    const w = world({ working: ["t"], notTheirs: ["t"], ownGroups: ["t"] });
    expect(await w.send("stop", { busy: true })).toMatchObject({ ok: true });
    expect(w.stopped).toEqual([]);
    expect(w.rows).toHaveLength(1);
    const none = world({ working: ["t"], notTheirs: ["t"] });
    await expect(none.send("stop", { busy: true })).rejects.toThrow("not yours");
    expect(none.rows).toEqual([]);
    const all = world({ working: ["t", "other"], notTheirs: ["other"], ownGroups: ["other"] });
    await all.send("@everyone stop");
    expect([all.groups.map(([threadId]) => threadId), all.stopped]).toEqual([["t", "other"], ["t"]]);
  });

  it("leaves the finished turn alone where only groups run, but not when the server itself stops the thread", async () => {
    const w = world({ onlyGroups: true });
    await w.press({ admin: false });
    expect([w.groups, w.stopped]).toEqual([[["t", { admin: false }]], []]);
    await w.press("server");
    expect(w.stopped).toEqual(["t"]);
  });

  it("does not end groups of helper tasks by a restart of the turn", async () => {
    const w = world({ working: ["t"] });
    await w.restart();
    expect([w.groups, w.stopped]).toEqual([[], ["t"]]);
  });

  it("leaves a real sentence, another's tag, an app's message, a routine and a spoken line alone", async () => {
    const quiet = async (text: string, input: Partial<TypedStop> = {}, over = {}) => {
      const w = world({ working: ["t"], ...over });
      expect(await w.send(text, { busy: true, ...input }), text).toBeNull();
      expect(w.stopped).toEqual([]);
    };
    await quiet("stop the server and restart it");
    await quiet("stoppen wir das Projekt?");
    await quiet("@Ben stop");
    await quiet("stop", { fromApp: true });
    await quiet("stop", { trigger: { kind: "routine" } as TypedStop["trigger"] });
    const spoken = world({ working: ["t"] });
    expect(await spoken.send("stop", { row: { via: "call" } })).toBeNull();
  });
});

describe("a pause", () => {
  it("ends the groups and the turn, also where only groups run", async () => {
    const w = world({ onlyGroups: true });
    await w.pause();
    expect([w.groups, w.stopped]).toEqual([[["t", "server"]], ["t"]]);
  });

  it("hears that a routine's turn may still run, which a person's Stop leaves unsaid", async () => {
    const w = world({ routine: true, stuckRoutine: true });
    await expect(w.pause()).rejects.toThrow("no answer");
    await w.press({ admin: false });
    await world({ routine: true }).pause();
  });

  it("hears that the turn may still run, which a person's Stop leaves unsaid, and frees the conversation either way", async () => {
    const w = world({ stuckTurn: true });
    await expect(w.pause()).rejects.toThrow("no answer");
    await w.press({ admin: false });
    expect([w.stopped, w.freed]).toEqual([["t", "t"], ["t", "t"]]);
  });
});

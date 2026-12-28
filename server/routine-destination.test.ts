import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { RoutineRequestCardData } from "../shared/routine-request.ts";
import { createAutomationDestinations } from "./automation-destinations.ts";
import { createRoutineDestinations, ownThreadTitle, type RoutineDestinationDeps } from "./routine-destination.ts";
import { routineHome } from "./routine-home.ts";
import { RoutineRequestService, type RoutineRequestMessage, type RoutineRequestStore } from "./routine-requests.ts";
import { RoutineManager } from "./routines.ts";

type Task = { threadId: string; title: string; routineRunId?: string; archivedAt?: number; askedAt?: number };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(options: { team?: Record<string, string>; hidden?: string[]; refusal?: string; outside?: boolean; notOwners?: boolean; failOpen?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seira-routine-destination-"));
  dirs.push(dir);
  const tasks: Record<string, Task[]> = {
    scout: [
      { threadId: "main-chat", title: "Main chat" }, { threadId: "reports", title: "Daily reports" }, { threadId: "ask", title: "Planning" },
      { threadId: "run", title: "A run", routineRunId: "run-1" }, { threadId: "archived", title: "Old", archivedAt: 1 },
      { threadId: "legacy", title: "Morning brief · Results" }, { threadId: "secret", title: "Someone else's chat" },
    ],
    other: [{ threadId: "other-main", title: "Other's chat" }],
  };
  const discarded: string[] = [];
  const taskByThread = (botId: string, threadId: string) => tasks[botId]?.find((task) => task.threadId === threadId);
  const bot = (id: string) => (tasks[id] ? { id, hidden: false } : null);
  const discard = (botId: string, threadId: string) => { discarded.push(threadId); tasks[botId] = tasks[botId]!.filter((task) => task.threadId !== threadId); };
  const privateTo = (threadId: string) => options.team?.[threadId] ?? null;
  const reporting = createAutomationDestinations({ store: { bot, taskByThread } as never, mainThread: (id) => (id === "scout" ? "main-chat" : "other-main"), runs: () => [], cloud: null });
  const routines = new RoutineManager({
    file: join(dir, "routines.json"), botState: () => "busy", goalState: () => "busy", createTask: () => null, startTurn: async () => {},
    isResultsThread: (botId, threadId) => { const task = taskByThread(botId, threadId); return Boolean(task && !task.routineRunId); },
    resolveResultsThread: reporting.routine, discardResultsThread: discard,
  });
  let opened = 0;
  const deps: RoutineDestinationDeps = {
    store: { bot, taskByThread } as never, mainThread: (id) => (id === "scout" ? "main-chat" : "other-main"),
    refusal: () => options.refusal ?? null, outsideWrote: () => options.outside === true, mainRefused: () => options.notOwners === true,
    readableFrom: () => (threadId) => !["secret", ...(options.hidden ?? [])].includes(threadId),
    team: options.team ? { privateTo, home: (routine) => routineHome(routine, { privateTo, task: taskByThread }) } : null,
    open: (botId, title) => { if (options.failOpen) return undefined; const threadId = `own-${++opened}`; tasks[botId]!.push({ threadId, title }); return threadId; },
    discard,
  };
  const threads = new Map<string, RoutineRequestMessage[]>();
  const store: RoutineRequestStore = {
    messagesFor: (id) => threads.get(id) ?? [],
    appendMessage: (id, message) => { const saved = { id: `m-${Math.random()}`, card: message.card }; threads.set(id, [...(threads.get(id) ?? []), saved]); return saved; },
    patchMessage: (id, messageId, patch) => { const found = threads.get(id)?.find((message) => message.id === messageId); if (found) found.card = patch.card; return found ?? null; },
  };
  const service = new RoutineRequestService({ store, routines, timeZone: () => "UTC", destinations: createRoutineDestinations(deps) });
  const submit = (proposal: unknown, from = "ask") => service.submit({ botId: "scout", threadId: from, proposal });
  const create = async (resultsTo?: string, from = "ask", extra: Record<string, unknown> = {}) => {
    const done = await submit({ action: "create", routine: { name: "Morning brief", instructions: `Brief ${Math.random()}`, schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] }, ...(resultsTo === undefined ? {} : { resultsTo }), ...extra } }, from);
    return { ...done, id: (done as unknown as { result: { resultId: string } }).result.resultId };
  };
  const update = (routineId: string, changes: unknown, from = "ask") => submit({ action: "update", routineId, changes }, from);
  const at = (id: string) => routines.listRoutines().find((routine) => routine.id === id)?.resultsThreadId;
  const undo = (requestId: string, threadId = "ask") => service.undo({ botId: "scout", threadId, requestId });
  const gone = (threadId: string) => { tasks.scout = tasks.scout!.filter((task) => task.threadId !== threadId); };
  return { gone, file: join(dir, "routines.json"), tasks, discarded, routines, service, submit, create, update, at, undo, threads, deps };
}

describe("where a routine set up in chat reports", () => {
  it("creates one for the main thread, a chosen thread, this chat, and a thread of its own", async () => {
    const f = setup();
    const main = await f.create("main"), chosen = await f.create("reports"), here = await f.create("here"), own = await f.create("own");
    expect([f.at(main.id), f.at(chosen.id), f.at(here.id), f.at(own.id)]).toEqual([undefined, "reports", "ask", "own-1"]);
    expect(main.detail).toContain("Reports go to the bot's main thread");
    expect(chosen.detail).toContain("Reports go to #Daily reports");
    expect(here.detail).toContain("Reports go to #Planning");
    expect(own.detail).toContain("Reports go to a thread of its own, the same one for every run");
    expect((await f.create()).detail).not.toContain("Reports go to");
    // Every run asks for its thread again: the routine's own one is kept, not sent back to the main thread.
    expect(f.routines.runNow(own.id)).toMatchObject({ resultsThreadId: "own-1" });
    expect(f.routines.runNow(own.id)).toMatchObject({ resultsThreadId: "own-1" });
    expect(f.routines.runNow(chosen.id)).toMatchObject({ resultsThreadId: "reports" });
    expect(f.routines.runNow(main.id)).toMatchObject({ resultsThreadId: "main-chat" });
  });

  it("moves an existing routine to each place, and Undo puts the old one back", async () => {
    const f = setup();
    const { id } = await f.create("reports");
    const own = await f.update(id, { resultsTo: "own" });
    expect(f.at(id)).toBe("own-1");
    expect(f.undo(own.requestId)).toMatchObject({ state: "undone" });
    expect(f.at(id)).toBe("reports");
    expect(f.discarded, "the empty thread goes with it").toEqual(["own-1"]);
    const main = await f.update(id, { resultsTo: "main" });
    expect(f.at(id)).toBeUndefined();
    expect(f.undo(main.requestId)).toMatchObject({ state: "undone" });
    expect(f.at(id)).toBe("reports");
    await f.update(id, { resultsTo: "main" });
    const here = await f.update(id, { resultsTo: "here" });
    expect(f.at(id)).toBe("ask");
    expect(f.undo(here.requestId)).toMatchObject({ state: "undone" });
    expect(f.at(id)).toBeUndefined();
    expect(f.discarded).toEqual(["own-1"]);
  });

  it("keeps the destination when a change or its Undo is about something else", async () => {
    const f = setup();
    const { id } = await f.create("reports");
    const renamed = await f.update(id, { name: "Evening brief" });
    expect(f.at(id)).toBe("reports");
    expect(renamed.detail).not.toContain("Reports go to");
    f.undo(renamed.requestId);
    expect(f.at(id)).toBe("reports");
  });

  it("uses its own thread again when asked twice, and Undo of the second keeps it", async () => {
    const f = setup();
    const { id } = await f.create("own");
    const again = await f.update(id, { resultsTo: "own" });
    expect(f.at(id)).toBe("own-1");
    f.undo(again.requestId);
    expect(f.at(id)).toBe("own-1");
    expect(f.discarded).toEqual([]);
  });

  it("removes the empty thread when the creation is undone, never a thread the person chose", async () => {
    const f = setup();
    const own = await f.create("own"), chosen = await f.create("reports");
    f.undo(own.requestId);
    f.undo(chosen.requestId);
    expect(f.routines.listRoutines()).toEqual([]);
    expect(f.discarded).toEqual(["own-1"]);
  });

  it("keeps one thread of its own after a rename", async () => {
    const f = setup();
    const { id } = await f.create("own");
    await f.update(id, { name: "Evening brief" });
    await f.update(id, { resultsTo: "own" });
    expect(f.at(id)).toBe("own-1");
    f.tasks.scout!.find((task) => task.threadId === "own-1")!.archivedAt = 1;
    await f.update(id, { resultsTo: "own" });
    expect(f.at(id), "an archived one is not used again").toBe("own-2");
  });

  it("never discards on Undo a thread the person chose since, or one another routine reports in", async () => {
    const f = setup();
    const own = await f.create("own");
    f.routines.update(own.id, { resultsThreadId: "reports" });
    f.undo(own.requestId);
    const shared = await f.create("own"), other = await f.create(f.at(shared.id));
    const apart = await f.update(other.id, { resultsTo: "own" });
    expect(f.at(other.id), "another routine's thread is not its own").not.toBe(f.at(shared.id));
    f.undo(apart.requestId);
    expect(f.at(other.id)).toBe(f.at(shared.id));
    const before = f.discarded.length;
    f.undo(shared.requestId);
    expect(f.discarded).toHaveLength(before);
    expect(f.discarded).not.toContain("reports");
  });

  it("Undo goes to the main thread when the earlier thread was deleted, and takes the rest of the change back too", async () => {
    const f = setup();
    const { id } = await f.create("reports");
    const own = await f.update(id, { resultsTo: "own", name: "Evening brief" });
    f.gone("reports");
    expect(f.undo(own.requestId)).toMatchObject({ state: "undone" });
    expect(f.routines.listRoutines()[0]).toMatchObject({ name: "Morning brief" });
    expect(f.at(id)).toBeUndefined();
    expect(f.discarded).toEqual(["own-1"]);
    expect(f.routines.runNow(id)).toMatchObject({ resultsThreadId: "main-chat" });
  });

  it("uses its own thread again after the person renamed it, and Undo removes it while it is empty", async () => {
    const f = setup();
    const own = await f.create("own"), moved = await f.create("reports"), away = await f.update(moved.id, { resultsTo: "own" });
    for (const threadId of ["own-1", "own-2"]) f.tasks.scout!.find((task) => task.threadId === threadId)!.title = "Inbox news";
    await f.update(own.id, { resultsTo: "own" });
    expect(f.at(own.id)).toBe("own-1");
    f.undo(away.requestId);
    expect(f.at(moved.id)).toBe("reports");
    f.undo(own.requestId);
    expect(f.discarded).toEqual(["own-2", "own-1"]);
  });

  it("still knows its own thread after Undo of a delete, and of a move away from an archived one", async () => {
    const f = setup();
    const { id } = await f.create("own"), ownThread = () => f.tasks.scout!.find((task) => task.threadId === "own-1")!;
    ownThread().archivedAt = 1;
    const second = await f.update(id, { resultsTo: "own" });
    expect(f.at(id)).toBe("own-2");
    f.undo(second.requestId);
    delete ownThread().archivedAt;
    await f.update(id, { resultsTo: "own" });
    expect(f.at(id)).toBe("own-1");
    const deleted = await f.submit({ action: "delete", routineId: id });
    const { restoredId } = f.undo(deleted.requestId) as { restoredId: string };
    await f.update(restoredId, { resultsTo: "own" });
    expect(f.at(restoredId)).toBe("own-1");
    expect(f.discarded).toEqual(["own-2"]);
  });

  it("does not take the person's thread for its own after Undo went back to it", async () => {
    const f = setup();
    const { id } = await f.create("reports");
    f.undo((await f.update(id, { resultsTo: "own" })).requestId);
    expect(f.at(id)).toBe("reports");
    await f.update(id, { resultsTo: "own" });
    expect(f.at(id)).toBe("own-2");
  });

  it("opens another when a second routine reports in its own thread, and Undo of a move by name removes none", async () => {
    const f = setup();
    const { id } = await f.create("own"), other = await f.create("own-1");
    await f.update(id, { resultsTo: "own" });
    expect([f.at(id), f.at(other.id)]).toEqual(["own-2", "own-1"]);
    f.routines.update(id, { resultsThreadId: "reports" });
    const back = await f.update(id, { resultsTo: "own-2" });
    f.undo(back.requestId);
    expect(f.at(id)).toBe("reports");
    expect(f.discarded).toEqual([]);
  });

  it("takes no thread for its own by its name alone, and never removes one", async () => {
    const f = setup();
    f.tasks.scout!.push({ threadId: "mine", title: "Reports: Morning brief" });
    const chosen = await f.create("mine");
    await f.update(chosen.id, { resultsTo: "own" });
    expect(f.at(chosen.id)).toBe("own-1");
    const own = await f.create("own");
    f.routines.update(own.id, { resultsThreadId: "mine" });
    f.undo(own.requestId);
    expect(f.discarded).toEqual([]);
  });

  it("remembers its own thread across a restart, and lists it to nobody", async () => {
    const f = setup();
    const { id } = await f.create("own");
    expect(f.routines.listRoutines()[0]).not.toHaveProperty("ownReportsThreadId");
    const saved = JSON.parse(readFileSync(f.file, "utf8")) as { requestReceipts?: object[] };
    expect(JSON.stringify(saved)).not.toContain("openedThreadId");
    const again = new RoutineManager({ file: f.file, botState: () => "busy", goalState: () => "busy", createTask: () => null, startTurn: async () => {} });
    expect(again.ownReportsThread(id)).toBe("own-1");
  });

  it("does not promise the main thread to a routine that a Cloud keeps out of it", async () => {
    const f = setup({ notOwners: true });
    const { id } = await f.create("reports");
    await expect(f.update(id, { resultsTo: "main" })).rejects.toMatchObject({ status: 403 });
    expect(f.at(id)).toBe("reports");
  });

  it("deletes with Undo back to the same thread", async () => {
    const f = setup();
    const { id } = await f.create("reports");
    const gone = await f.submit({ action: "delete", routineId: id });
    const undone = f.undo(gone.requestId);
    expect(undone).toMatchObject({ state: "undone" });
    expect(f.at((undone as { restoredId: string }).restoredId)).toBe("reports");
  });

  it.each([
    ["a run's hidden thread", "run"], ["a deleted or unknown thread", "gone"], ["an archived thread", "archived"],
    ["another person's private thread", "secret"], ["another bot's thread", "other-main"],
  ])("refuses %s and changes nothing", async (_what, threadId) => {
    const f = setup();
    const { id } = await f.create("reports");
    const cards = f.threads.get("ask")!.length;
    await expect(f.update(id, { resultsTo: threadId, name: "Must not apply" })).rejects.toMatchObject({ status: 404, message: expect.stringContaining("list_threads") });
    await expect(f.create(threadId)).rejects.toMatchObject({ status: 404 });
    expect(f.routines.listRoutines()).toHaveLength(1);
    expect(f.routines.listRoutines()[0]).toMatchObject({ name: "Morning brief", resultsThreadId: "reports" });
    expect(f.threads.get("ask")).toHaveLength(cards);
  });

  it("refuses an old results thread, which every run would leave again", async () => {
    const f = setup();
    await expect(f.create("legacy")).rejects.toMatchObject({ status: 409, message: expect.stringContaining("own") });
    expect(ownThreadTitle("Brief · Results")).toBe("Reports: Brief");
    expect(ownThreadTitle("x".repeat(80))).not.toMatch(/ · Results$/);
  });

  it("refuses a chat outside work drives, a routine outside work wrote, and a limit-reset routine", async () => {
    await expect(setup({ refusal: "Not from here." }).create("main")).rejects.toMatchObject({ status: 403, message: "Not from here." });
    const outside = setup({ outside: true }), { id } = await outside.create("reports");
    await expect(outside.update(id, { resultsTo: "main" })).rejects.toMatchObject({ status: 403 });
    const f = setup();
    await expect(f.create("own", "ask", { schedule: { type: "limit_reset", engine: "claude" } })).rejects.toMatchObject({ status: 409 });
    expect(f.tasks.scout!.some((task) => task.title.startsWith("Reports:"))).toBe(false);
  });

  it("checks the thread again when the card applies, and leaves no thread behind when the change fails", async () => {
    const f = setup();
    const { id } = await f.create("main");
    const update = await f.service.propose({ botId: "scout", threadId: "ask", proposal: { action: "update", routineId: id, changes: { resultsTo: "reports" } } });
    f.tasks.scout = f.tasks.scout!.filter((task) => task.threadId !== "reports");
    expect(f.service.resolve({ botId: "scout", threadId: "ask", requestId: update.requestId, behavior: "allow" })).toMatchObject({ state: "invalid", status: 404 });
    expect(f.at(id)).toBeUndefined();
    const destinations = createRoutineDestinations(f.deps);
    const payload: Pick<RoutineRequestCardData, "operation" | "botId" | "threadId"> = { botId: "scout", threadId: "ask", operation: { action: "update", routineId: id, expectedUpdatedAt: 0, changes: { resultsTo: "own" } } };
    expect(() => destinations.apply(payload, f.routines, () => { throw new Error("disk full"); })).toThrow("disk full");
    expect(f.discarded).toEqual(["own-1"]);
    await expect(setup({ failOpen: true }).create("own")).rejects.toMatchObject({ status: 409 });
  });

  describe("on a Team Cloud", () => {
    const team = { ask: "bob", reports: "bob", ben: "ben" };
    it("keeps a routine asked for in a private chat in the person's own chats", async () => {
      const f = setup({ team });
      expect(f.at((await f.create("here")).id)).toBe("ask");
      expect(f.at((await f.create("reports")).id)).toBe("reports");
      for (const wanted of ["main", "own"]) await expect(f.create(wanted), wanted).rejects.toMatchObject({ status: 409, message: expect.stringContaining("shared chat") });
    });

    it("lets the shared chat send to itself only", async () => {
      const f = setup({ team });
      f.tasks.scout!.push({ threadId: "ben", title: "Ben's notes" }, { threadId: "side", title: "Another shared thread" });
      const { id } = await f.create("main", "main-chat");
      expect(f.at(id)).toBe("main-chat");
      for (const wanted of ["own", "side", "ask", "ben"]) await expect(f.update(id, { resultsTo: wanted }, "main-chat"), wanted).rejects.toMatchObject({ status: 409 });
      expect(f.at(id)).toBe("main-chat");
    });

    it("never changes who reads a routine made in the editor, which no chat asked for", async () => {
      const f = setup({ team });
      const make = (resultsThreadId: string) => f.routines.create({ name: "Pay rise", prompt: `Case ${resultsThreadId}`, botId: "scout", schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 }, resultsThreadId } as never).id;
      const mine = make("ask"), everyones = make("main-chat");
      for (const wanted of ["main", "own"]) await expect(f.update(mine, { resultsTo: wanted }), wanted).rejects.toMatchObject({ status: 409 });
      await expect(f.update(mine, { resultsTo: "here" }, "main-chat")).rejects.toMatchObject({ status: 409 });
      for (const wanted of ["here", "reports", "main"]) await expect(f.update(everyones, { resultsTo: wanted }), wanted).rejects.toMatchObject({ status: 409 });
      expect([f.at(mine), f.at(everyones)]).toEqual(["ask", "main-chat"]);
      expect((await f.update(everyones, { resultsTo: "main" }, "main-chat")).detail).toContain("Reports go to #Shared chat");
      await f.update(mine, { resultsTo: "reports" });
      expect(f.at(mine)).toBe("reports");
    });

    it("Undo never makes one person's routine everyone's when their earlier chat was deleted", async () => {
      const f = setup({ team: { ...team, plans: "bob" } });
      f.tasks.scout!.push({ threadId: "plans", title: "Bob's plans" });
      const { id } = await f.create("reports");
      const editor = f.routines.create({ name: "Pay rise", prompt: "Case", botId: "scout", schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 }, resultsThreadId: "reports" } as never).id;
      for (const routineId of [id, editor]) {
        const moved = await f.update(routineId, { resultsTo: "plans" });
        const before = f.tasks.scout!;
        f.gone("reports");
        expect(f.undo(moved.requestId)).toMatchObject({ state: "invalid" });
        expect(f.at(routineId)).toBe("plans");
        f.tasks.scout = before;
      }
    });

    it("Undo of a shared routine goes back to the shared chat when its earlier thread was deleted", async () => {
      const f = setup({ team });
      f.tasks.scout!.push({ threadId: "side", title: "Another shared thread" });
      const id = f.routines.create({ name: "Standup", prompt: "Say it", botId: "scout", schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 }, resultsThreadId: "side" } as never).id;
      const moved = await f.update(id, { resultsTo: "main" }, "main-chat");
      f.gone("side");
      expect(f.undo(moved.requestId, "main-chat")).toMatchObject({ state: "undone" });
      expect(f.at(id)).toBeUndefined();
    });

    it("never sends one person's routine to another person's chat, also when it could be read", async () => {
      const f = setup({ team });
      f.tasks.scout!.push({ threadId: "ben", title: "Ben's notes" });
      await expect(f.create("ben")).rejects.toMatchObject({ status: 409 });
    });
  });
});

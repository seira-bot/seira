import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { RESULTS_MAIN, type RoutineInput } from "../shared/routines.ts";
import { createAutomationDestinations } from "./automation-destinations.ts";
import { createResultsByDefault } from "./results-by-default.ts";
import { createRoutineDestinations } from "./routine-destination.ts";
import { RoutineRequestService, type RoutineRequestMessage, type RoutineRequestStore } from "./routine-requests.ts";
import { RoutineManager, type Routine } from "./routines.ts";

type Task = { threadId: string; title: string; createdAt: number; askedAt?: number; archivedAt?: number; routineRunId?: string };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(options: { threads?: number; shown?: boolean | undefined; chosenMain?: string; without?: true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seira-results-by-default-"));
  dirs.push(dir);
  const world = {
    shown: "shown" in options ? options.shown : true as boolean | undefined, chosenMain: options.chosenMain,
    tasks: [{ threadId: "everyday", title: "Everyday", createdAt: 1, askedAt: 20 }, { threadId: "project", title: "Project", createdAt: 2, askedAt: 10 }].slice(0, options.threads ?? 2) as Task[],
  };
  const messages = new Map<string, any[]>(), discarded: string[] = [];
  const taskByThread = (_botId: string, threadId: string) => world.tasks.find((task) => task.threadId === threadId);
  const bot = (id: string) => (id === "scout" ? { id, hidden: false } : null);
  const appendMessage = (id: string, message: any) => { const saved = { id: `m-${Math.random()}`, ...message }; messages.set(id, [...(messages.get(id) ?? []), saved]); return saved; };
  const store = { bot, taskByThread, messagesFor: (id: string) => messages.get(id) ?? [], appendMessage,
    patchMessage: (id: string, messageId: string, patch: any) => Object.assign(messages.get(id)!.find((message) => message.id === messageId), patch) };
  let opened = 0, routines: RoutineManager;
  const open = (_botId: string, title: string) => { const threadId = `reports-${++opened}`; world.tasks.push({ threadId, title, createdAt: 100 + opened }); return threadId; };
  const discard = (_botId: string, threadId: string) => { discarded.push(threadId); world.tasks = world.tasks.filter((task) => task.threadId !== threadId); };
  const mainThread = () => world.chosenMain ?? "everyday";
  const byDefault = createResultsByDefault({
    store: store as never, tasks: () => world.tasks, chosenMain: () => world.chosenMain, threadsShown: () => world.shown, open, language: () => "en",
    reportThreads: () => new Set(routines.listRoutines().flatMap((routine) => routines.ownReportsThread(routine.id) ?? [])),
  });
  const reporting = createAutomationDestinations({ store: store as never, mainThread, runs: () => [], cloud: null, ...(options.without ? {} : { byDefault }) });
  const file = join(dir, "routines.json");
  const start = () => routines = new RoutineManager({
    file, botState: () => "busy", goalState: () => "busy", createTask: () => null, startTurn: async () => {},
    isResultsThread: (botId, threadId) => Boolean(taskByThread(botId, threadId)), resolveResultsThread: reporting.routine, discardResultsThread: discard,
    onRunChanged: (run) => byDefault.explain(run, () => routines.listRoutines().find((routine) => routine.id === run.routineId)),
  });
  start();
  const make = (extra: Partial<RoutineInput> = {}) => routines.create({ name: "Morning brief", prompt: `Brief ${Math.random()}`, botId: "scout", schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 }, ...extra } as RoutineInput).id;
  const run = (id: string) => routines.runNow(id)!;
  const saved = (id: string) => routines.listRoutines().find((routine) => routine.id === id)!;
  return { world, make, run, saved, messages, discarded, store, byDefault, restart: start, patch: (id: string, value: string | null) => routines.update(id, { resultsThreadId: value }), routines: () => routines,
    service: () => new RoutineRequestService({ store: store as unknown as RoutineRequestStore & { messagesFor(id: string): RoutineRequestMessage[] }, routines, timeZone: () => "UTC", destinations: createRoutineDestinations({
      store: store as never, mainThread, refusal: () => null, outsideWrote: () => false, mainRefused: () => false, readableFrom: () => () => true, team: null, open, discard }) }) };
}

describe("where an automation reports when nobody chose a place", () => {
  it("opens one results thread, and every run and a restart keep it", () => {
    const f = setup(), id = f.make();
    expect(f.saved(id).resultsThreadId, "nothing opens before a run").toBeUndefined();
    expect(f.run(id)).toMatchObject({ resultsThreadId: "reports-1" });
    expect(f.run(id)).toMatchObject({ resultsThreadId: "reports-1" });
    f.restart();
    expect(f.run(id)).toMatchObject({ resultsThreadId: "reports-1" });
    expect(f.world.tasks.map((task) => task.title)).toEqual(["Everyday", "Project", "Reports: Morning brief"]);
    expect(f.saved(id)).toMatchObject({ resultsThreadId: "reports-1", resultsByDefault: true });
    expect(f.routines().ownReportsThread(id)).toBe("reports-1");
  });

  it("says once, as the thread's first line, why the reports are there", () => {
    const f = setup(), id = f.make();
    f.run(id); f.run(id);
    expect(f.messages.get("reports-1")).toEqual([expect.objectContaining({ role: "bot", kind: "activity", tool: { ok: true, name: expect.stringMatching(/^notice: “Morning brief” reports here because/) } })]);
    expect(f.messages.has("everyday")).toBe(false);
  });

  it.each<[string, Parameters<typeof setup>[0] & object]>([
    ["the bot has one thread", { threads: 1 }],
    ["the person chose a main thread", { chosenMain: "project" }],
    ["the window hides threads", { shown: false }],
    ["no window has said whether it shows threads", { shown: undefined }],
    ["the server has its own rule, as a Team Cloud does", { without: true }],
  ])("keeps the main thread when %s", (_why, options) => {
    const f = setup(options), id = f.make();
    expect(f.run(id)).toMatchObject({ resultsThreadId: options.chosenMain ?? "everyday" });
    expect(f.world.tasks.some((task) => task.title.startsWith("Reports:"))).toBe(false);
    expect(f.saved(id)).not.toHaveProperty("resultsByDefault", true);
  });

  it("leaves room goals, the daily brief and limit resets alone", () => {
    const { byDefault } = setup();
    const routine = { botId: "scout", name: "A", target: "bot", schedule: { type: "interval" } } as unknown as Routine;
    expect(byDefault.thread(routine)).toMatchObject({ byDefault: true });
    for (const other of [{ target: "room-goal" }, { deliver: "brief" }, { schedule: { type: "limit_reset" } }, { resultsToMain: true }]) expect(byDefault.thread({ ...routine, ...other } as never), JSON.stringify(other)).toBeUndefined();
  });

  it("does not count an archived thread, a run, or another automation's results thread as a second thread", () => {
    const f = setup({ threads: 1 });
    f.world.tasks.push({ threadId: "old", title: "Old", createdAt: 3, archivedAt: 4 }, { threadId: "run", title: "Run", createdAt: 5, routineRunId: "r" });
    expect(f.run(f.make())).toMatchObject({ resultsThreadId: "everyday" });
    f.world.tasks.push({ threadId: "hook", title: "Hook · Results", createdAt: 5 }, { threadId: "gone", title: "Reports: Deleted since", createdAt: 5 });
    expect(f.run(f.make()), "results threads nobody wrote in").toMatchObject({ resultsThreadId: "everyday" });
    f.world.tasks.push({ threadId: "project", title: "Project", createdAt: 6 });
    expect(f.run(f.make({ name: "First" }))).toMatchObject({ resultsThreadId: "reports-1" });
    f.world.tasks = f.world.tasks.filter((task) => task.threadId !== "project");
    const second = f.make({ name: "Second" });
    expect(f.run(second)).toMatchObject({ resultsThreadId: "everyday" });
    f.world.tasks.find((task) => task.threadId === "reports-1")!.askedAt = 30;
    expect(f.run(second), "a person wrote in it, so it is a conversation of theirs").toMatchObject({ resultsThreadId: "reports-2" });
  });

  it("keeps a place the person chose, the main thread too", () => {
    const f = setup(), named = f.make({ resultsThreadId: "project" }), main = f.make({ resultsThreadId: RESULTS_MAIN });
    expect(f.run(named)).toMatchObject({ resultsThreadId: "project" });
    expect(f.run(main)).toMatchObject({ resultsThreadId: "everyday" });
    f.restart();
    expect(f.run(main)).toMatchObject({ resultsThreadId: "everyday" });
    expect(f.saved(main)).toMatchObject({ resultsToMain: true });
    expect(f.world.tasks).toHaveLength(2);
  });

  it("moves an automation from before this rule at its next run, and leaves its earlier reports where they are", () => {
    const f = setup({ shown: undefined }), id = f.make();
    const before = f.run(id);
    f.world.shown = true;
    expect(f.run(id)).toMatchObject({ resultsThreadId: "reports-1" });
    expect(f.routines().listRuns().find((run) => run.id === before.id)).toMatchObject({ resultsThreadId: "everyday" });
  });

  it("moves an old automatic results thread's automation too", () => {
    const f = setup();
    f.world.tasks.push({ threadId: "legacy", title: "Morning brief · Results", createdAt: 3 });
    expect(f.run(f.make({ resultsThreadId: "legacy" }))).toMatchObject({ resultsThreadId: "reports-1" });
  });

  it("opens another one after the person deletes or archives it", () => {
    const f = setup(), id = f.make();
    f.run(id);
    f.world.tasks = f.world.tasks.filter((task) => task.threadId !== "reports-1");
    expect(f.run(id)).toMatchObject({ resultsThreadId: "reports-2" });
    f.world.tasks.find((task) => task.threadId === "reports-2")!.archivedAt = 1;
    expect(f.run(id)).toMatchObject({ resultsThreadId: "reports-3" });
  });

  it("does not let an archived main thread the person had chosen count as their choice", () => {
    const f = setup(), id = f.make();
    f.world.tasks.push({ threadId: "third", title: "Third", createdAt: 3, archivedAt: 4 });
    f.world.chosenMain = "third";
    expect(f.run(id)).toMatchObject({ resultsThreadId: "reports-1" });
  });

  it("writes no reason into a thread the person chose, also an empty one", () => {
    const f = setup(), id = f.make({ resultsThreadId: "project" });
    f.run(id);
    expect(f.messages.has("project")).toBe(false);
  });

  it("tells a thread it opened from one it uses again, so only a new one is taken back when a run cannot be saved", () => {
    const f = setup(), id = f.make();
    expect(f.byDefault.thread(f.saved(id))).toEqual({ threadId: "reports-1", byDefault: true, opened: true });
    f.run(id);
    expect(f.byDefault.thread(f.saved(id))).toEqual({ threadId: f.saved(id).resultsThreadId, byDefault: true });
  });

  it("is no edit of the automation, so Undo of an earlier change still works after the run", async () => {
    const f = setup(), id = f.make(), service = f.service();
    const { requestId } = await service.submit({ botId: "scout", threadId: "everyday", proposal: { action: "update", routineId: id, changes: { name: "Evening brief" } } });
    const at = f.saved(id).updatedAt;
    f.run(id);
    expect(f.saved(id).updatedAt).toBe(at);
    expect(service.undo({ botId: "scout", threadId: "everyday", requestId })).toMatchObject({ state: "undone" });
    expect(f.saved(id)).toMatchObject({ name: "Morning brief", resultsThreadId: "reports-1", resultsByDefault: true });
  });

  it("goes back to the main thread while the person hides threads, and to the same results thread after", () => {
    const f = setup(), id = f.make();
    f.run(id);
    f.world.shown = false;
    expect(f.run(id)).toMatchObject({ resultsThreadId: "everyday" });
    f.world.shown = true;
    expect(f.run(id)).toMatchObject({ resultsThreadId: "reports-1" });
    f.world.shown = undefined;
    expect(f.run(id), "a restarted server keeps it before a window reports").toMatchObject({ resultsThreadId: "reports-1" });
  });

  it("keeps its results thread on a save that leaves the place to Seira, and leaves it when the person chooses", () => {
    const f = setup(), id = f.make();
    f.run(id);
    f.patch(id, null);
    expect(f.saved(id)).toMatchObject({ resultsThreadId: "reports-1", resultsByDefault: true });
    f.patch(id, RESULTS_MAIN);
    expect(f.run(id)).toMatchObject({ resultsThreadId: "everyday" });
    f.patch(id, "reports-1");
    expect(f.saved(id).resultsByDefault).toBeUndefined();
    f.world.shown = false;
    expect(f.run(id), "now it is the person's choice").toMatchObject({ resultsThreadId: "reports-1" });
  });

  it("Undo of a move asked for in chat puts back the place Seira picked, or the main thread the person had chosen", async () => {
    const f = setup(), id = f.make(), service = f.service();
    f.run(id);
    const move = async (resultsTo: string) => (await service.submit({ botId: "scout", threadId: "everyday", proposal: { action: "update", routineId: id, changes: { resultsTo } } })).requestId;
    const undo = (requestId: string) => expect(service.undo({ botId: "scout", threadId: "everyday", requestId })).toMatchObject({ state: "undone" });
    undo(await move("project"));
    expect(f.run(id)).toMatchObject({ resultsThreadId: "reports-1" });
    expect(f.saved(id).resultsByDefault).toBe(true);
    await move("main");
    expect(f.saved(id).resultsToMain).toBe(true);
    undo(await move("project"));
    expect(f.saved(id)).toMatchObject({ resultsToMain: true });
    expect(f.run(id)).toMatchObject({ resultsThreadId: "everyday" });
  });
});

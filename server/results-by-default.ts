// Where an automation reports when nobody chose a place for it. While the person sees each bot's threads and the bot has
// several, "the main thread" is only the one they last wrote in, so reports would land in the middle of other work: they
// go to one results thread of the automation's own instead. A bot with one thread, a chosen main thread, or a window that
// hides threads keeps the main thread. A Team Cloud has its own rule (docs/team-cloud.md "Routines").
import type { MainThreadCandidate } from "./main-thread.ts";
import { ownThreadTitle } from "./routine-destination.ts";
import type { Routine, RoutineRun } from "./routines.ts";
import { serverLine } from "./server-lines.ts";
import type { Store } from "./store.ts";

export interface ResultsByDefaultDeps {
  store: Pick<Store, "appendMessage" | "messagesFor" | "taskByThread">;
  /** Whether the person's window lists threads; undefined until a window has said so since this server started. */
  threadsShown(): boolean | undefined;
  /** The conversations the bot's main thread is picked from. */
  tasks(botId: string): readonly MainThreadCandidate[];
  chosenMain(botId: string): string | undefined;
  /** The threads that were opened for automations' reports. */
  reportThreads(): ReadonlySet<string>;
  open(botId: string, title: string): string | undefined;
  language(threadId: string): string | undefined;
}

/** How Seira names a results thread it opens, also for an automation deleted since. */
const RESULTS_TITLE = /^Reports: | · Results$/u;

export type DefaultResults = { threadId: string; byDefault: true; opened?: true };
export type ResultsByDefault = ReturnType<typeof createResultsByDefault>;

export function createResultsByDefault(deps: ResultsByDefaultDeps) {
  const { store } = deps;
  return {
    /** The results thread this automation's next run reports into, opened when it has none yet; undefined for the main thread. */
    thread(routine: Routine): DefaultResults | undefined {
      if (routine.target !== "bot" || routine.resultsToMain || routine.deliver || routine.schedule.type === "limit_reset") return undefined;
      const shown = deps.threadsShown(), open = deps.tasks(routine.botId).filter((task) => !task.routineRunId && task.archivedAt === undefined);
      const main = deps.chosenMain(routine.botId);
      if (shown === false || (main && open.some((task) => task.threadId === main))) return undefined;
      const current = routine.resultsByDefault && routine.resultsThreadId ? store.taskByThread(routine.botId, routine.resultsThreadId) : undefined;
      if (current && !current.routineRunId && current.archivedAt === undefined) return { threadId: current.threadId, byDefault: true };
      if (!shown) return undefined;
      const reports = deps.reportThreads();
      const conversation = (task: MainThreadCandidate) => task.askedAt !== undefined || !(reports.has(task.threadId) || RESULTS_TITLE.test(store.taskByThread(routine.botId, task.threadId)?.title ?? ""));
      if (open.filter(conversation).length < 2) return undefined;
      const earlier = routine.ownReportsThreadId ? open.find((task) => task.threadId === routine.ownReportsThreadId) : undefined;
      if (earlier) return { threadId: earlier.threadId, byDefault: true };
      const threadId = deps.open(routine.botId, ownThreadTitle(routine.name));
      return threadId ? { threadId, byDefault: true, opened: true } : undefined;
    },
    /** The first line of a thread opened this way says why it is there. */
    explain(run: Pick<RoutineRun, "botId" | "routineName" | "resultsThreadId">, routineOf: () => Pick<Routine, "resultsByDefault" | "resultsThreadId"> | undefined): void {
      const threadId = run.resultsThreadId;
      if (!threadId || !store.taskByThread(run.botId, threadId) || store.messagesFor(threadId).length > 0) return;
      const routine = routineOf();
      if (!routine?.resultsByDefault || routine.resultsThreadId !== threadId) return;
      store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: `notice: ${serverLine(deps.language(threadId), "server.routines.ownResults", { name: run.routineName })}`, ok: true } });
    },
  };
}

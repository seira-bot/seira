import { PublicError } from "./public-error.ts";
import type { RoutineRun } from "./routines.ts";
import type { Store } from "./store.ts";

export function assertTrashCleanupComplete(owner: { tasks?: readonly { purgingAt?: number }[] } | null): void {
  if (owner?.tasks?.some((task) => task.purgingAt !== undefined)) {
    throw new PublicError("Wait for Seira to finish removing conversations from the Trash. Then try again.", 409);
  }
}

export function detachRoutineRunsFrom(threadId: string, runs: readonly RoutineRun[], sync: (run: RoutineRun) => void): void {
  for (const run of runs) {
    if (run.resultsThreadId === threadId || run.sourceThreadId === threadId) sync(run);
  }
}

export const THREAD_TRASH_DAYS = 30;
export const THREAD_TRASH_MS = THREAD_TRASH_DAYS * 24 * 60 * 60 * 1000;
export const THREAD_TRASH_SWEEP_MS = 6 * 60 * 60 * 1000;

export const isTrashed = (task: { trashedAt?: number }): boolean => task.trashedAt !== undefined;
export const isLiveTask = (task: { trashedAt?: number }): boolean => task.trashedAt === undefined;

/** When the sweep removes a thread that went to the Trash at `trashedAt`. */
export const purgeAtOf = (trashedAt: number): number => trashedAt + THREAD_TRASH_MS;

const TRASH_ROUTE = /^\/api\/(?:trash$|(?:bots|groups)\/[\w-]+\/tasks\/[\w-]+\/(?:restore|permanent)$)/;
const THREAD_PATH = /^\/api\/threads\/([\w-]+)(?:\/|$)/;
const TASK_PATH = /^\/api\/(?:bots|groups)\/[\w-]+\/tasks\/([\w-]+)(?:\/|$)/;
const COMPUTER_CONTROL_PATH = /^\/api\/bots\/[\w-]+\/computer\/control$/;
const ATTACHMENT_PATH = /^\/api\/attachments\/([\w.-]+)$/;

/** The 404 a request gets when it names a thread in the Trash, or a file only such threads hold; null for any other request. The Trash routes are the only way to reach a trashed thread. */
export function trashedRequestRefusal(input: { path: string; method?: string; query: URLSearchParams; trashed(): ReadonlySet<string>; referencing(name: string): readonly string[]; underRemoval(name: string): readonly string[] }): string | null {
  const { path, query } = input;
  if (isTrashRoute(path)) return null;
  // A viewer's lease outlives its conversation, so a POST to the computer control still reaches the lease release; the route refuses every other action.
  if (input.method === "POST" && COMPUTER_CONTROL_PATH.test(path)) return null;
  const trashed = input.trashed();
  if (trashed.size === 0) return null;
  const ids = [THREAD_PATH.exec(path)?.[1], TASK_PATH.exec(path)?.[1], ...query.getAll("threadId")];
  if (ids.some((id) => id !== undefined && trashed.has(id))) return "no such conversation";
  const attachment = ATTACHMENT_PATH.exec(path)?.[1];
  if (attachment !== undefined) {
    const holders = [...input.referencing(attachment), ...input.underRemoval(attachment)];
    if (holders.length > 0 && holders.every((id) => trashed.has(id))) return "no such attachment";
  }
  return null;
}

export const isTrashRoute = (path: string): boolean => TRASH_ROUTE.test(path);

export interface TrashedThreadGrants {
  forgetComputerControl(threadId: string): readonly string[];
  announceControl(botId: string): void;
  forgetShares(threadIds: readonly string[]): void;
  forgetRun(threadId: string): void;
}

/** What a thread granted while it was live ends when it goes to the Trash. Restore does not bring it back. */
export function revokeTrashedThreadGrants(threadId: string, deps: TrashedThreadGrants): void {
  for (const botId of deps.forgetComputerControl(threadId)) deps.announceControl(botId);
  deps.forgetShares([threadId]);
  deps.forgetRun(threadId);
}

export interface ThreadTrashOptions {
  store: Pick<Store, "trashedThreads" | "purgeTrashedThread">;
  now?: () => number;
  log?: (line: string) => void;
}

/** Removes threads that stayed in the Trash for 30 days, and finishes a removal that a stop cut short. */
export function createThreadTrash({ store, now = Date.now, log = () => {} }: ThreadTrashOptions) {
  let timer: ReturnType<typeof setInterval> | undefined;
  const sweep = (): number => {
    const at = now();
    let removed = 0;
    for (const { owner, task } of store.trashedThreads()) {
      if (task.purgingAt === undefined && at < purgeAtOf(task.trashedAt)) continue;
      try {
        if (store.purgeTrashedThread(owner, task.threadId, at)) removed += 1;
      } catch (error) {
        log(`trash sweep: could not remove a thread: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (removed > 0) log(`trash sweep: removed ${removed} thread${removed === 1 ? "" : "s"}`);
    return removed;
  };
  return {
    sweep,
    start(): void {
      sweep();
      timer ??= setInterval(sweep, THREAD_TRASH_SWEEP_MS);
      timer.unref();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}

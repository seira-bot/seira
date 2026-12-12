import type { Store } from "./store.ts";

export const THREAD_TRASH_DAYS = 30;
export const THREAD_TRASH_MS = THREAD_TRASH_DAYS * 24 * 60 * 60 * 1000;
export const THREAD_TRASH_SWEEP_MS = 6 * 60 * 60 * 1000;

export const isTrashed = (task: { trashedAt?: number }): boolean => task.trashedAt !== undefined;
export const isLiveTask = (task: { trashedAt?: number }): boolean => task.trashedAt === undefined;

/** When the sweep removes a thread that went to the Trash at `trashedAt`. */
export const purgeAtOf = (trashedAt: number): number => trashedAt + THREAD_TRASH_MS;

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

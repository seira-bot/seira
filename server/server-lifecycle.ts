/** What holds this server now: a move, a server update or a restart. `unknown`: a state could not be read. */
export type LifecycleHold = "moving" | "updating" | "restarting" | "unknown";

export const LIFECYCLE_HOLD_TEXT: Record<LifecycleHold, string> = {
  moving: "This server is being moved. Try again when the move is done.",
  updating: "This server is updating. Try again when the update is done.",
  restarting: "This server is restarting. Try again when it is back.",
  unknown: "This server could not check whether a move or an update runs. Try again in a moment.",
};

/** The one guard for a restart, a server update and a move: each refuses while another holds the server, and their
 * requests run one at a time, so two of them never both find the server idle. */
export interface ServerLifecycle {
  /** What holds the server now, or null when it is idle. */
  hold(): Promise<LifecycleHold | null>;
  /** Runs one lifecycle request at a time. */
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  restarting(): boolean;
  setRestarting(on: boolean): void;
}

export function createServerLifecycle(sources: { moving(): boolean; updating(): Promise<boolean> | boolean }): ServerLifecycle {
  let restarting = false;
  let queue: Promise<unknown> = Promise.resolve();
  return {
    async hold() {
      if (restarting) return "restarting";
      try {
        if (sources.moving()) return "moving";
        return (await sources.updating()) ? "updating" : null;
      } catch {
        return "unknown";
      }
    },
    exclusive(work) {
      const next = queue.then(work);
      queue = next.catch(() => {});
      return next;
    },
    restarting: () => restarting,
    setRestarting(on) {
      restarting = on;
    },
  };
}

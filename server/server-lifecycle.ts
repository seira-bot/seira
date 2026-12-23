/** What holds this server now: a move, a server update or a restart. `unknown`: a state could not be read. */
export type LifecycleHold = "moving" | "updating" | "restarting" | "unknown";

export const LIFECYCLE_HOLD_TEXT: Record<LifecycleHold, string> = {
  moving: "This server is being moved. Try again when the move is done.",
  updating: "This server is updating. Try again when the update is done.",
  restarting: "This server is restarting. Try again when it is back.",
  unknown: "This server could not check whether a move or an update runs. Try again in a moment.",
};

/** The one guard for a restart, a server update and a move: each refuses while another holds the server, and their
 * requests run one at a time, so two of them never both find the server idle. The server counts as idle only when every
 * source answers `false`; anything else is a hold. */
export interface ServerLifecycle {
  /** What holds the server now, or null when it is idle. */
  hold(): Promise<LifecycleHold | null>;
  /** `unknown` while a recovery record of a restart or an update can't be read, else null. Every lifecycle action refuses on it. */
  recoveryHold(): Promise<LifecycleHold | null>;
  /** What holds the server apart from its own restart: checked again at the moment a restart stops the server. */
  holdApartFromRestart(): Promise<LifecycleHold | null>;
  /** What holds the server apart from a move, which a clone's own hold counts as and would hide. */
  holdApartFromMove(): Promise<LifecycleHold | null>;
  /** Why no new bot turn may start now, or null. From the moment a restart or an update is accepted until its end is
   * proven, no new turn starts, so the work the person was told about is all the work it stops. */
  turnHold(): "restarting" | "updating" | "unknown" | null;
  /** Runs one lifecycle request at a time. */
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  restarting(): boolean;
  setRestarting(on: boolean): void;
}

export function createServerLifecycle(sources: {
  moving(): boolean;
  updating(): Promise<boolean> | boolean;
  /** An update that is not over, until its end is proven. */
  updateHandoff?(): boolean;
  /** True while a recovery record that a restart or an update needs can't be confirmed (unreadable or invalid). */
  recovery?(): boolean;
}): ServerLifecycle {
  let restarting = false;
  let queue: Promise<unknown> = Promise.resolve();
  async function recoveryHold(): Promise<LifecycleHold | null> {
    try {
      return sources.recovery?.() === false || sources.recovery === undefined ? null : "unknown";
    } catch {
      return "unknown";
    }
  }
  async function holdApartFromRestart(apartFromMove = false): Promise<LifecycleHold | null> {
    try {
      if ((await recoveryHold()) !== null) return "unknown";
      const moving = !apartFromMove && sources.moving();
      if (moving !== false) return moving === true ? "moving" : "unknown";
      const updating = await sources.updating();
      if (updating !== false) return updating === true ? "updating" : "unknown";
      return null;
    } catch {
      return "unknown";
    }
  }
  return {
    hold: async () => (restarting ? "restarting" : holdApartFromRestart()),
    holdApartFromRestart: () => holdApartFromRestart(),
    holdApartFromMove: async () => (restarting ? "restarting" : holdApartFromRestart(true)),
    recoveryHold,
    turnHold() {
      if (restarting) return "restarting";
      try {
        if (sources.recovery?.() === true) return "unknown";
      } catch {
        return "unknown";
      }
      try {
        return sources.updateHandoff?.() === true ? "updating" : null;
      } catch {
        return "updating";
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

/** The running bot turns, or null when the count can't be read or is not a whole number: a caller treats that as unknown. */
export function turnCount(read: () => number): number | null {
  try {
    const count = read();
    return Number.isInteger(count) && count >= 0 ? count : null;
  } catch {
    return null;
  }
}

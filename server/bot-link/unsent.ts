// How long a hand-off may wait for the peer of a guest link to take it.
import type { LinkState } from "./link-state.ts";
import type { Frame } from "./protocol.ts";

export const UNREACHED = "The other side could not be reached in time.";

export interface UnsentDeps {
  limitMs: number | undefined;
  now(): number;
  state(): LinkState | null;
  save(): void;
  /** A hand-off this side sent whose result has not come back. */
  open(id: string): boolean;
  ended(id: string): boolean;
}

export function createUnsent({ limitMs, now, state, save, open, ended }: UnsentDeps) {
  /** When this side began to note what the peer took. A hand-off from before then may be with the peer already. */
  let since = 0, begun = false;
  const notes = (): Record<string, number> => {
    const kept = state();
    if (!kept) return {};
    if (!kept.taken) { kept.taken = {}; since = now(); begun = true; }
    return kept.taken;
  };
  return {
    /** Whether a hand-off waited too long for the peer to take it. One the peer took is bound by the peer's own clocks. */
    overdue: (id: string, createdAt: number): boolean => limitMs !== undefined && notes()[id] === undefined && now() - Math.max(createdAt, since) >= limitMs,
    /** The peer acknowledged this frame. */
    took(frame: Frame): void {
      if (limitMs === undefined || frame.t !== "handoff" || !state() || !open(frame.id) || notes()[frame.id] !== undefined) return;
      notes()[frame.id] = now();
      save();
    },
    /** Whether the peer never said it took this hand-off: once it has the cancel, no result comes. */
    untaken: (id: string): boolean => limitMs !== undefined && notes()[id] === undefined,
    /** Forgets the hand-offs that ended. True when the record is to be saved. */
    prune(): boolean {
      if (limitMs === undefined) return false;
      const taken = notes(), over = Object.keys(taken).filter(ended), first = begun;
      begun = false;
      for (const id of over) delete taken[id];
      return first || over.length > 0;
    },
  };
}

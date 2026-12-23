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
  return {
    /** Whether a hand-off waited too long for the peer to take it. One the peer took is bound by the peer's own clocks. */
    overdue: (id: string, createdAt: number): boolean => limitMs !== undefined && state()?.taken?.[id] === undefined && now() - createdAt >= limitMs,
    /** The peer acknowledged this frame. */
    took(frame: Frame): void {
      const kept = state();
      if (limitMs === undefined || frame.t !== "handoff" || !kept || !open(frame.id) || kept.taken?.[frame.id] !== undefined) return;
      (kept.taken ??= {})[frame.id] = now();
      save();
    },
    /** Forgets the hand-offs that ended. True when there were any. */
    prune(): boolean {
      const taken = state()?.taken ?? {}, over = Object.keys(taken).filter(ended);
      for (const id of over) delete taken[id];
      return over.length > 0;
    },
  };
}

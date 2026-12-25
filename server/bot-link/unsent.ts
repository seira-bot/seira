// What a guest link notes of each hand-off it sends: that its start was recorded, and that the peer took it, which bounds
// how long it may wait.
import type { LinkState } from "./link-state.ts";
import type { Frame } from "./protocol.ts";

export const UNREACHED = "The other side could not be reached in time.";

export interface UnsentDeps {
  limitMs: number | undefined;
  /** The link keeps an activity record. */
  records: boolean;
  now(): number;
  state(): LinkState | null;
  save(): void;
  /** A hand-off this side sent whose result has not come back. */
  open(id: string): boolean;
  ended(id: string): boolean;
}

export function createUnsent({ limitMs, records, now, state, save, open, ended }: UnsentDeps) {
  let begun = false;
  const notes = (): Record<string, number> => {
    const kept = state();
    if (!kept) return {};
    if (!kept.taken) { kept.taken = {}; kept.takenSince = now(); begun = true; }
    return kept.taken;
  };
  /** Forgets the hand-offs that ended. */
  const drop = (kept: Record<string, number>): boolean => {
    const over = Object.keys(kept).filter(ended);
    for (const id of over) delete kept[id];
    return over.length > 0;
  };
  return {
    /** True once for a hand-off, also when a restart sends it again. */
    starts(id: string): boolean {
      const kept = state();
      if (!records || !kept) return records;
      kept.started ??= {};
      if (kept.started[id] !== undefined) return false;
      drop(kept.started);
      kept.started[id] = now();
      // The hand-off goes out although the note is not on disk: at worst, a restart records its start again.
      try { save(); } catch { /* written with the next change */ }
      return true;
    },
    /** Whether a hand-off waited too long for the peer to take it. One the peer took is bound by the peer's own clocks. */
    overdue: (id: string, createdAt: number): boolean => limitMs !== undefined && notes()[id] === undefined && now() - Math.max(createdAt, state()?.takenSince ?? 0) >= limitMs,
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
      const dropped = drop(state()?.started ?? {});
      if (limitMs === undefined) return dropped;
      const over = drop(notes()), first = begun;
      begun = false;
      return dropped || first || over;
    },
  };
}

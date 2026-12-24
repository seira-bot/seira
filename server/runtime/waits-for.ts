// A hand-off that starts only when earlier hand-offs of the same goal are done.
import type { RuntimeStore } from "./store.ts";
import { awaited, clip, isTerminal } from "./tree.ts";
import type { Assignment, Mode } from "./types.ts";

/** How many earlier hand-offs one may name. */
export const WAITS_FOR_MAX = 10;

/** Handed out to start later, and not started yet. */
const unstarted = (a: Pick<Assignment, "executions" | "waitsFor">): boolean => a.executions === 0 && (a.waitsFor?.length ?? 0) > 0;
export const waitsNow = (a: Assignment): boolean => a.status === "queued" && unstarted(a);
/** What it waits for failed or was stopped, so only the person starts or closes it. Only such work is parked before its first turn. */
export const isBlocked = (a: Assignment): boolean => a.status === "needs_input" && unstarted(a);

/** An unreadable row must not stop every tick: work that waits for it asks the person, like work whose earlier one is gone. */
function readable(store: Pick<RuntimeStore, "get">, id: string): Assignment | undefined {
  try { return store.get(id); } catch { return undefined; }
}

/** What it waits for: `open` can still be done, `lost` cannot (it failed, it was stopped, or its record is gone). */
export function earlierOf(store: Pick<RuntimeStore, "get">, a: Assignment): { open: Assignment[]; lost: Array<Assignment | undefined>; lastDoneAt: number } {
  const rows = (a.waitsFor ?? []).map(id => readable(store, id));
  return {
    open: rows.filter((row): row is Assignment => row !== undefined && !isTerminal(row)),
    lost: rows.filter(row => row === undefined || (isTerminal(row) && row.status !== "completed")),
    lastDoneAt: Math.max(0, ...rows.map(row => row?.finishedAt ?? 0)),
  };
}

const goalOf = (store: Pick<RuntimeStore, "get">, a: Assignment): string => store.get(a.rootId)?.goalRunId ?? a.rootId;

/** Whether `from` can only be done after one of `ancestors`, which all wait for the new hand-off. */
function needs(store: Pick<RuntimeStore, "get" | "children">, from: Assignment, ancestors: ReadonlySet<string>): boolean {
  const seen = new Set<string>();
  const next = [from];
  for (let a = next.pop(); a; a = next.pop()) {
    if (ancestors.has(a.id)) return true;
    if (seen.has(a.id) || isTerminal(a)) continue;
    seen.add(a.id);
    if (a.executions === 0) next.push(...(a.waitsFor ?? []).flatMap(id => store.get(id) ?? []));
    next.push(...awaited(store.children(a.id)));
  }
  return false;
}

/** Why a new hand-off from `lineage` (the requesting turn last) may not wait for `ids`, in words for the bot that asked. */
export function waitsForProblem(store: Pick<RuntimeStore, "get" | "children">, ids: readonly string[], lineage: readonly Assignment[], mode: Mode): string | undefined {
  if (mode === "notify") return "A one-way notice cannot wait for other work: leave waits_for out, or leave reply out";
  if (ids.length > WAITS_FOR_MAX) return `waits_for names at most ${WAITS_FOR_MAX} earlier hand-offs`;
  const requester = lineage.at(-1);
  const ancestors = new Set(lineage.map(a => a.id));
  for (const id of ids) {
    const earlier = store.get(id);
    if (!requester || !earlier || goalOf(store, earlier) !== goalOf(store, requester)) {
      return `"${clip(id, 64)}" is not an earlier hand-off of this goal, so nothing was sent. In waits_for, name the requestId of a receipt for work already handed out for this goal`;
    }
    if (needs(store, earlier, ancestors)) {
      return `"${earlier.id}" itself waits for the work you are doing now, so each would wait for the other and neither would finish. Nothing was sent: hand this out without waits_for, or finish your turn first`;
    }
    if (isTerminal(earlier) && earlier.status !== "completed") {
      return `"${earlier.id}" already ended without being done, so work that waits for it would never start. Nothing was sent: hand that work out again first, then name its new requestId`;
    }
  }
  return undefined;
}

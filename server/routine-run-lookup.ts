/** Lookups of one run in the ledger. Each answers a copy of the run it finds, never the whole list, so a caller cannot change the ledger. */
import { cloneRun } from "./routine-clone.ts";
import type { RoutineRun } from "./routines.ts";

/** One run by id, or null. */
export function runById(runs: readonly RoutineRun[], id: string): RoutineRun | null {
  const run = runs.find((candidate) => candidate.id === id);
  return run ? cloneRun(run) : null;
}

/** The run of a bot that is running or waiting now, or null. With `target`, only a run of that kind. */
export function activeRunOf(runs: readonly RoutineRun[], botId: string, target?: RoutineRun["target"]): RoutineRun | null {
  const run = runs.find((candidate) => (target === undefined || candidate.target === target) && candidate.botId === botId && ["running", "waiting"].includes(candidate.status));
  return run ? cloneRun(run) : null;
}

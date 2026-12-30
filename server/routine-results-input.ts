// What an edit says about where a routine reports, put on the routine.
import { RESULTS_MAIN } from "../shared/routines.ts";
import { PublicError } from "./public-error.ts";
import type { Routine, RoutineInput, RoutineManagerOptions } from "./routines.ts";

type ResultsHooks = Pick<RoutineManagerOptions, "resolveResultsThread" | "isResultsThread" | "discardResultsThread">;

/** Returns how to take back a thread it opened. Omitted keeps the place; null is "nobody chose one"; RESULTS_MAIN is the
 * person's choice of the main thread. */
export function applyResultsInput(routine: Routine, value: RoutineInput["resultsThreadId"], hooks: ResultsHooks): (() => void) | undefined {
  if (routine.target !== "bot") {
    if (value != null) throw new PublicError("Results threads are only available for bot routines", 400);
    delete routine.resultsThreadId; delete routine.resultsByDefault; delete routine.resultsToMain;
    return;
  }
  if (!routine.resultsThreadId) delete routine.resultsByDefault;
  if (value === undefined || (value === null && routine.resultsByDefault)) return;
  if (value === RESULTS_MAIN) {
    // Kept as said; each run decides whether this routine's writer may report there.
    // Said again, as the editor does on every save, it keeps the chat a writer who may not has been given instead.
    if (routine.resultsToMain) return;
    delete routine.resultsThreadId; delete routine.resultsByDefault;
    routine.resultsToMain = true;
    return;
  }
  if (value === null) {
    const destination = hooks.resolveResultsThread?.(routine, true);
    delete routine.resultsThreadId; delete routine.resultsByDefault; delete routine.resultsToMain;
    if (!destination || destination.main) return;
    routine.resultsThreadId = destination.threadId;
    return () => hooks.discardResultsThread?.(routine.botId, destination.threadId);
  }
  if (typeof value !== "string" || !value.trim() || !hooks.isResultsThread?.(routine.botId, value.trim())) throw new PublicError("Choose a visible results thread belonging to this bot", 400);
  routine.resultsThreadId = value.trim();
  delete routine.resultsByDefault; delete routine.resultsToMain;
}

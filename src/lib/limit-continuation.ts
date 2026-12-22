import { isLimitResetSchedule } from "../../shared/limit-reset";
import type { Routine, RoutineRun } from "@/lib/routines";

export interface Continuation {
  id: string;
  /** Seira set it up by itself. */
  automatic: boolean;
  /** Null while the reset's time is not known. */
  at: number | null;
}

/** The one-time automation that continues this conversation after a limit's reset and has not started yet. Conversations
 * that waited for the same AI start apart, so an automatic one can be past its reset and queued for a few minutes. */
export function continuationOf({ routines, routineRuns }: { routines?: readonly Routine[]; routineRuns?: readonly RoutineRun[] }, botId: string, threadId: string): Continuation | undefined {
  for (const routine of routines ?? []) {
    if (routine.botId !== botId || routine.sourceThreadId !== threadId || !isLimitResetSchedule(routine.schedule) || routine.schedule.repeat !== "once") continue;
    const automatic = routine.autoContinue === true;
    if (routine.enabled) return { id: routine.id, automatic, at: routine.nextRunAt };
    const queued = automatic ? routineRuns?.find((run) => run.routineId === routine.id && run.status === "queued") : undefined;
    if (queued) return { id: routine.id, automatic, at: queued.retryAt ?? queued.scheduledFor };
  }
  return undefined;
}

export const sameContinuation = (a: Continuation | undefined, b: Continuation | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.id === b.id && a.automatic === b.automatic && a.at === b.at);

// Security invariant: on a self-hosted server that other people sign in to, a routine runs at the level of whoever wrote
// what it does, not of whoever starts it. So the conversation each run opens is that person's (self-hosted-members.ts
// reads who opened it), and a run never goes on in a conversation that is not confined yet.
import type { Routine } from "../routines.ts";

export interface MemberRoutinesDeps {
  /** The person without the admin role who last changed what this routine does, if one did. */
  writer(routineId: string): string | undefined;
  /** Turns this person starts are confined now. */
  confined(person: string | undefined): boolean;
  /** Turns in this conversation are confined already. */
  driven(threadId: string): boolean;
  opened(threadId: string, person: string): void;
}

export function createMemberRoutines(deps: MemberRoutinesDeps) {
  return {
    writer: deps.writer,
    /** A run opened this conversation. */
    opened(routineId: string | undefined, threadId: string): void {
      const person = routineId ? deps.writer(routineId) : undefined;
      if (person) deps.opened(threadId, person);
    },
    /** Whether a run of this routine may go on in this conversation. */
    mayJoin: (routineId: string, threadId: string): boolean => !deps.confined(deps.writer(routineId)) || deps.driven(threadId),
  };
}

/** What the scheduler and a switch or a new time change: none of it is what the routine does. */
const NOT_ITS_WORK = new Set<keyof Routine>(["enabled", "schedule", "updatedAt", "nextRunAt", "heldFor", "wakeAt", "notBefore", "warning", "checkedAt",
  "checkTrouble", "skippedRuns", "lastSkippedAt", "skippedOccurrences", "failureStreak", "noStartStreak", "weekRuns", "runOnStartup"]);

/** Whether a save left what the routine does as it was: a person who only pauses it or moves its time did not write it. */
export function sameRoutineWork(before: Routine, after: Routine): boolean {
  const work = (routine: Routine) => JSON.stringify(Object.entries(routine).filter(([key, value]) => value !== undefined && !NOT_ITS_WORK.has(key as keyof Routine))
    .sort(([a], [b]) => (a < b ? -1 : 1)));
  return work(before) === work(after);
}

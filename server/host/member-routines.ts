// Security invariant: on a self-hosted server that other people sign in to, an automation runs at the level of whoever
// wrote what it does, not of whoever starts it. So the conversation each run opens is that person's (self-hosted-members.ts
// reads who opened it), and a run never goes on in a conversation that is not confined yet. A run keeps the writer of the
// words it carries: they change while it waits or works.
import type { createCloudRoutineAuthors } from "../cloud-lending.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import type { Routine } from "../routines.ts";
import { personKey } from "../person-key.ts";

/** What starts a run: a routine, a webhook or an app trigger. */
export interface StartRef { id: string; workflowId?: string }
type RunRef = { id: string; routineId: string; workflowId?: string };

export interface MemberRoutinesDeps {
  /** Null where no conversation is confined by who wrote in it: the desktop app, a Cloud and a hosted workspace. */
  records: Pick<ReturnType<typeof createCloudRoutineAuthors>, "writer" | "wrote" | "unwrote"> | null;
  /** The writer a run was made with. */
  runWriter(runId: string): string | undefined;
  /** Turns this person starts are confined now. */
  confined(person: string | undefined): boolean;
  /** Turns in this conversation are confined already. */
  driven(threadId: string): boolean;
  opened(threadId: string, person: string): void;
}

const steps = (workflowId: string) => `workflow:${workflowId}`;

export function createMemberRoutines(deps: MemberRoutinesDeps) {
  const { records } = deps;
  /** The person without the admin role who last wrote what this does, its workflow included, if one did. */
  const writer = (id: string, workflowId?: string): string | undefined =>
    records?.writer(id) ?? (workflowId === undefined ? undefined : records?.writer(steps(workflowId)));
  const runBy = (run: RunRef): string | undefined => deps.runWriter(run.id) ?? writer(run.routineId, run.workflowId);
  const wrote = (auth: RequestAuth, key: string): void => {
    if (ownerOrAdmin(auth)) records?.unwrote(key);
    else if (auth.kind === "session") records?.wrote(key, personKey(auth.session));
  };
  /** A start cut off its workflow keeps the workflow's words as its own. */
  const keepWords = (start: StartRef): void => {
    const person = start.workflowId === undefined ? undefined : records?.writer(steps(start.workflowId));
    if (person) records?.wrote(start.id, person);
  };
  return {
    writer,
    /** A save of a start. `words`: it wrote what the start does, more than a pause or another time. */
    startSaved(auth: RequestAuth, before: StartRef | undefined, after: StartRef, words: boolean): void {
      if (before?.workflowId !== undefined && before.workflowId !== after.workflowId) keepWords(before);
      if (words) wrote(auth, after.id);
    },
    /** A save of a workflow's steps. `from`: the start whose words became the steps. */
    workflowSaved(auth: RequestAuth, workflowId: string, from?: string): void {
      const earlier = from === undefined ? undefined : records?.writer(from);
      if (earlier && ownerOrAdmin(auth)) records?.wrote(steps(workflowId), earlier);
      else wrote(auth, steps(workflowId));
    },
    /** Before a workflow goes, while its starts still name it. */
    workflowRemoved(workflowId: string, starts: readonly string[]): void {
      for (const id of starts) keepWords({ id, workflowId });
      records?.unwrote(steps(workflowId));
    },
    /** A run opened this conversation. */
    opened(run: RunRef, threadId: string): void {
      const person = runBy(run);
      if (person) deps.opened(threadId, person);
    },
    /** Whether this run may go on in this conversation. */
    mayJoin: (run: RunRef, threadId: string): boolean => !deps.confined(runBy(run)) || deps.driven(threadId),
  };
}

export type MemberRoutines = ReturnType<typeof createMemberRoutines>;

/** What the scheduler and a switch or a new time change: none of it is what the routine does. */
const NOT_ITS_WORK = new Set<keyof Routine>(["enabled", "schedule", "updatedAt", "nextRunAt", "heldFor", "wakeAt", "notBefore", "warning", "checkedAt",
  "checkTrouble", "skippedRuns", "lastSkippedAt", "skippedOccurrences", "failureStreak", "noStartStreak", "weekRuns", "runOnStartup"]);

/** Whether a save left what the routine does as it was: a person who only pauses it or moves its time did not write it. */
export function sameRoutineWork(before: Routine, after: Routine): boolean {
  const work = (routine: Routine) => JSON.stringify(Object.entries(routine).filter(([key, value]) => value !== undefined && !NOT_ITS_WORK.has(key as keyof Routine))
    .sort(([a], [b]) => (a < b ? -1 : 1)));
  return work(before) === work(after);
}

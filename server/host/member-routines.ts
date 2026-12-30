// Security invariant: on a self-hosted server that other people sign in to, an automation runs at the level of whoever
// wrote what it does, not of whoever starts it. So the conversation each run opens is that person's (self-hosted-members.ts
// reads who opened it), and a run never goes on in a conversation that is not confined yet. A run keeps the writer of the
// words it carries: they change while it waits or works.
import type { createCloudRoutineAuthors } from "../cloud-lending.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import type { Workflow } from "../../shared/workflows.ts";
import type { Routine } from "../routines.ts";
import { personKey } from "../person-key.ts";

/** What starts a run: a routine, a webhook or an app trigger. */
export interface StartRef { id: string; prompt?: string; workflowId?: string }
type RunRef = { id: string; routineId: string; workflowId?: string };

export interface MemberRoutinesDeps {
  /** Null where no conversation is confined by who wrote in it: the desktop app, a Cloud and a hosted workspace. */
  records: Pick<ReturnType<typeof createCloudRoutineAuthors>, "writer" | "wrote" | "unwrote"> | null;
  /** The writer a run was made with. */
  runWriter(runId: string): string | undefined;
  /** Turns this person starts are confined now. */
  confined(person: string | undefined): boolean;
  /** A confined person known to be a user: what their words answer shows no skill either. */
  user(person: string | undefined): boolean;
  /** Turns in this conversation are confined already. */
  driven(threadId: string): boolean;
  opened(threadId: string, person: string): void;
}

const steps = (workflowId: string) => `workflow:${workflowId}`;

export function createMemberRoutines(deps: MemberRoutinesDeps) {
  const { records } = deps;
  /** Steps a confined person wrote that were deleted or replaced since the start: whoever puts them back did not write them. */
  const earlier: { workflow: Workflow; person: string }[] = [];
  const remember = (workflow: Workflow): void => {
    const person = records?.writer(steps(workflow.id));
    if (!person || !deps.confined(person)) return;
    earlier.push({ workflow, person });
    if (earlier.length > 100) earlier.shift();
  };
  /** Of the people whose words these are, a known user, else one who is confined, else the first. */
  const confinedFirst = (people: readonly (string | undefined)[]): string | undefined =>
    people.find(deps.user) ?? people.find(deps.confined) ?? people.find(Boolean);
  /** A record goes to a confined person from one who is not, and to a user from a confined person nobody can name. */
  const goesTo = (person: string, writer: string | undefined): boolean =>
    deps.confined(person) && (!deps.confined(writer) || (deps.user(person) && !deps.user(writer)));
  /** The person without the admin role who last wrote what this does, its workflow included, if one did. `earlier`: the
   * writer of the run it takes up again. */
  const writer = (id: string, workflowId?: string, earlier?: string): string | undefined =>
    records ? confinedFirst([earlier, records.writer(id), workflowId === undefined ? undefined : records.writer(steps(workflowId))]) : undefined;
  const runBy = (run: RunRef): string | undefined => writer(run.routineId, run.workflowId, deps.runWriter(run.id));
  /** Security invariant: only new words take a record over from a confined person. A save that leaves their words as they
   * were changes no record, whoever saves, and what else a confined person changes is theirs. */
  const saved = (auth: RequestAuth, key: string, words: boolean, other: boolean): void => {
    if (!records) return;
    if (ownerOrAdmin(auth)) { if (words) records.unwrote(key); return; }
    if (auth.kind !== "session") return;
    const person = personKey(auth.session);
    if (words || (other && goesTo(person, records.writer(key)))) records.wrote(key, person);
  };
  /** A start cut off its workflow keeps the workflow's words as its own. */
  const keepWords = (id: string, workflowId: string): void => {
    const person = writer(id, workflowId);
    if (person) records?.wrote(id, person);
  };
  return {
    writer,
    /** A save of a start. `other`: something besides its words changed that is more than a pause or another time. */
    startSaved(auth: RequestAuth, before: StartRef | undefined, after: StartRef, other = false): void {
      if (before?.workflowId !== undefined && before.workflowId !== after.workflowId) keepWords(after.id, before.workflowId);
      saved(auth, after.id, !before || !sameWords(before.prompt, after.prompt), other);
    },
    /** A save of a workflow, over `before` when it was there. `starts`: what runs it. New steps are also theirs to run, so
     * who writes them takes the starts over too; a start that did not take the new `copy` still holds the earlier words. */
    workflowSaved(auth: RequestAuth, before: Workflow | undefined, after: Workflow, starts: readonly StartRef[] = [], copy?: string): void {
      const words = !before || !sameSteps(before, after);
      if (before && words) remember(before);
      saved(auth, steps(after.id), words, before?.name !== after.name);
      const back = words ? earlier.find(({ workflow }) => sameSteps(workflow, after)) : undefined;
      if (back && goesTo(back.person, records?.writer(steps(after.id)))) records?.wrote(steps(after.id), back.person);
      if (words && !(auth.kind === "session" && !ownerOrAdmin(auth) && deps.confined(personKey(auth.session)))) {
        for (const start of starts) if (copy !== undefined && sameWords(start.prompt, copy)) records?.unwrote(start.id);
      }
    },
    /** A start's words became the steps of a new workflow, which it runs now. */
    wordsMoved(auth: RequestAuth, id: string, workflowId: string): void {
      const saver = ownerOrAdmin(auth) || auth.kind !== "session" ? undefined : personKey(auth.session);
      const person = confinedFirst([records?.writer(id), saver]);
      if (person) records?.wrote(steps(workflowId), person);
      records?.unwrote(id);
    },
    /** Before a workflow goes, while its starts still name it. */
    workflowRemoved(workflow: Workflow, starts: readonly string[]): void {
      const workflowId = workflow.id;
      remember(workflow);
      for (const id of starts) keepWords(id, workflowId);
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

/** A save may trim the text again, which writes nothing. */
const sameWords = (before: string | undefined, after: string | undefined): boolean => before?.trim() === after?.trim();

/** Whether two saves have the same steps in the same order, wherever they sit on the canvas. No bot reads a note. */
function sameSteps(before: Workflow, after: Workflow): boolean {
  const words = ({ steps, connections }: Workflow) => JSON.stringify([steps.filter((step) => step.kind !== "note").map(({ position: _position, ...step }) => step), connections], (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : typeof value === "string" ? value.trim() : value);
  return words(before) === words(after);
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

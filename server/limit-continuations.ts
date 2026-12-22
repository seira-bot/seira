// Work a usage limit cut off carries on in its conversation once that limit resets: the one definition of that
// continuation, for the stopped turn's button (routes/limit-resets.ts) and for the server doing it by itself.
import { readFileSync } from "node:fs";

import type { LimitResetSchedule } from "../shared/limit-reset.ts";
import { writeFileAtomic } from "./atomic.ts";
import type { Routine, RoutineInput, RoutineManager, RoutineRun } from "./routines.ts";

/** Automatic continuations in a row that met the limit again before the person decides whether to go on. */
export const MAX_AUTOMATIC_CONTINUATIONS = 3;
const MAX_TITLE = 60;
const CONTINUES = "Continue the conversation “";

/** What the continuation is told: the previous turn stopped on the limit, so it picks up from there without redoing work. */
export function continueInstructions(title: string, engine: string): string {
  return `${CONTINUES}${title}” where it stopped. Your previous turn here was cut off because ${engine}'s usage limit ` +
    "was reached before you finished. Read the conversation and check the current state first (files, messages sent, anything started): " +
    "time has passed, and part of the work may be done. Then pick up exactly where you left off and finish the work; do not redo " +
    "what is already done. Then say in a sentence or two what you finished.";
}

export interface LimitContinuation { name: string; instructions: string; schedule: Omit<LimitResetSchedule, "at"> }

export function limitContinuation(title: string, engine: { id: string; name: string }): LimitContinuation {
  const short = title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 1).trimEnd()}…` : title;
  return {
    name: `Continue “${short}”`.slice(0, 80), instructions: continueInstructions(short, engine.name),
    schedule: { type: "limit_reset", engine: engine.id, repeat: "once" },
  };
}

type Conversation = Pick<Routine, "botId"> & { threadId: string };
const continues = (routine: Routine, { botId, threadId }: Conversation) => routine.botId === botId && routine.sourceThreadId === threadId &&
  routine.schedule.type === "limit_reset" && routine.schedule.repeat === "once";

/** The one-time automation that already waits for the reset to continue this conversation, whoever made it. */
export function waitingContinuation(routines: readonly Routine[], conversation: Conversation): Routine | undefined {
  return routines.find((routine) => routine.enabled && continues(routine, conversation));
}

/** The ones that only pick the cut-off turn up again: not a task of its own that was planned for the reset. */
export function cutOffContinuations(routines: readonly Routine[], conversation: Conversation): Routine[] {
  return routines.filter((routine) => routine.enabled && continues(routine, conversation) && (routine.autoContinue || routine.prompt.includes(CONTINUES)));
}

export interface LimitContinuationDeps {
  /** How many automatic continuations in a row each conversation has had, kept across restarts. */
  file: string;
  /** Null while the routines are still being loaded. */
  routines(): Pick<RoutineManager, "create" | "remove" | "listRoutines" | "listRuns"> | null;
  /** The setting, and nothing on this server turns such takeovers off. */
  enabled(): boolean;
  /** The conversation is one the person's own work runs in, unconfined, so its continuation runs as its turns do. */
  mayContinue(botId: string, threadId: string): boolean;
  /** The conversation's title, or null when the bot has no such conversation. */
  threadTitle(botId: string, threadId: string): string | null;
  threadEngine(botId: string, threadId: string): string | undefined;
  engineName(engine: string): string;
  created?(routineId: string, threadId: string): void;
  removed?(routineId: string): void;
  /** Runs once the failure that is being settled is done with; tests run it at once. */
  later?(work: () => void): void;
}

type StoppedRun = Pick<RoutineRun, "routineId" | "botId" | "ownerCause">;

export function createLimitContinuations(deps: LimitContinuationDeps) {
  const later = deps.later ?? queueMicrotask;
  const inARow = new Map<string, number>();
  try {
    const saved: unknown = JSON.parse(readFileSync(deps.file, "utf8"));
    for (const [threadId, count] of Object.entries(saved ?? {})) if (Number.isSafeInteger(count) && count > 0) inARow.set(threadId, count);
  } catch { /* none saved yet */ }

  const count = (threadId: string, next: number): void => {
    if ((inARow.get(threadId) ?? 0) === next) return;
    if (next) inARow.set(threadId, next);
    else inARow.delete(threadId);
    try { writeFileAtomic(deps.file, JSON.stringify(Object.fromEntries(inARow)), { mode: 0o600 }); }
    catch (error) { console.error(`limit continuations: could not save: ${error instanceof Error ? error.message : String(error)}`); }
  };

  const runsOf = (statuses: readonly RoutineRun["status"][]) =>
    new Set(deps.routines()?.listRuns().filter((run) => statuses.includes(run.status)).map((run) => run.routineId));
  /** Not started yet: still waiting for the reset, or queued behind the other conversations that waited for it. */
  const unstarted = (match: (routine: Routine) => boolean): Routine[] => {
    const own = deps.routines()?.listRoutines().filter((routine) => routine.autoContinue && match(routine)) ?? [];
    const queued = own.length ? runsOf(["queued"]) : new Set();
    return own.filter((routine) => routine.enabled || queued.has(routine.id));
  };
  const drop = (routines: readonly Routine[]): void => {
    for (const { id } of routines) {
      try { if (deps.routines()?.remove(id)) deps.removed?.(id); }
      catch (error) { console.error(`limit continuations: could not remove ${id}: ${error instanceof Error ? error.message : String(error)}`); }
    }
  };

  /** Why this conversation gets no automatic continuation, or the engine it waits for. */
  const engineToWaitFor = (botId: string, threadId: string): { id: string; title: string } | null => {
    if (!deps.enabled() || (inARow.get(threadId) ?? 0) >= MAX_AUTOMATIC_CONTINUATIONS || !deps.mayContinue(botId, threadId)) return null;
    const title = deps.threadTitle(botId, threadId), id = deps.threadEngine(botId, threadId);
    return title === null || !id ? null : { id, title };
  };

  /** A turn the engine's usage limit stopped, that nothing else carries on: it continues by itself after the reset. */
  const turnStopped = (botId: string, threadId: string): Routine | undefined => {
    try {
      const manager = deps.routines(), routines = manager?.listRoutines() ?? [];
      const existing = waitingContinuation(routines, { botId, threadId });
      if (existing) return existing;
      const engine = engineToWaitFor(botId, threadId);
      if (!manager || !engine) return undefined;
      const { name, instructions, schedule } = limitContinuation(engine.title, { id: engine.id, name: deps.engineName(engine.id) });
      const input: RoutineInput = { name, prompt: instructions, botId, schedule };
      const routine = manager.create(input, undefined, { threadId });
      count(threadId, (inARow.get(threadId) ?? 0) + 1);
      deps.created?.(routine.id, threadId);
      // The ones before it have run: one row a conversation in Automations is enough.
      const unfinished = runsOf(["queued", "running", "waiting"]);
      drop(routines.filter((earlier) => earlier.autoContinue && continues(earlier, { botId, threadId }) && !unfinished.has(earlier.id)));
      return routine;
    } catch (error) {
      console.error(`limit continuations: ${threadId} does not continue by itself: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };

  const automaticThread = (run: StoppedRun): string | undefined => run.ownerCause !== "usage_limit" ? undefined
    : deps.routines()?.listRoutines().find((routine) => routine.id === run.routineId && routine.autoContinue)?.sourceThreadId;

  return {
    turnStopped,
    /** True when a run that failed is an automatic continuation the limit stopped again, and another one takes over. */
    runStopped(run: StoppedRun): boolean {
      const threadId = automaticThread(run);
      if (!threadId || !engineToWaitFor(run.botId, threadId)) return false;
      later(() => turnStopped(run.botId, threadId));
      return true;
    },
    /** An automatic continuation the limit stopped and that none follows: the person hears it, whatever was told before. */
    runGaveUp: (run: StoppedRun): boolean => automaticThread(run) !== undefined,
    /** The person wrote in this conversation: what they say now goes first, and the count starts again. */
    personWrote(threadId: string): void {
      count(threadId, 0);
      drop(unstarted((routine) => routine.sourceThreadId === threadId));
    },
    turnWorked(threadId: string): void { count(threadId, 0); },
    conversationDeleted(threadId: string): void {
      count(threadId, 0);
      drop(unstarted((routine) => routine.sourceThreadId === threadId));
    },
    /** The setting went off: nothing waits any more. */
    turnedOff(): void { drop(unstarted(() => true)); },
  };
}

export type LimitContinuations = ReturnType<typeof createLimitContinuations>;

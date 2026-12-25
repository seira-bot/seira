// Where a routine a bot sets up or changes in chat sends its reports ("Post results to" in the editor): the bot's main
// thread, a thread of its own that every run reuses, or one of that bot's threads. Only a thread the asking conversation
// may see counts, and on a Team Cloud only the person's own chat or the bot's shared one, whichever the routine is for.
import type { RoutineRequestCardData, RoutineRequestOperation, RoutineRequestResultsTo } from "../shared/routine-request.ts";
import { legacyResultsThread } from "./automation-destinations.ts";
import { PUBLIC_ERROR_MARK } from "./public-error.ts";
import { redactSecretsInText } from "./redact.ts";
import type { RoutinePlace } from "./routine-home.ts";
import type { ParsedRoutineProposal } from "./routine-request-schemas.ts";
import type { Routine, RoutineManager } from "./routines.ts";
import { serverLine } from "./server-lines.ts";
import { threadTitleFrom, type Store } from "./store.ts";

export class RoutineDestinationError extends Error {
  readonly [PUBLIC_ERROR_MARK] = true;
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "RoutineDestinationError";
    this.status = status;
  }
}

export interface RoutineDestinationDeps {
  store: Pick<Store, "bot" | "taskByThread">;
  mainThread(botId: string): string | undefined;
  /** Why this conversation may not choose where reports go at all, else null. */
  refusal(fromThreadId: string): string | null;
  /** Outside work wrote it, so it never reports where a person works, whatever it names. */
  outsideWrote(routineId: string): boolean;
  readableFrom(fromThreadId: string): (threadId: string) => boolean;
  /** On a Team Cloud only. */
  team: { privateTo(threadId: string): string | null; home(routine: RoutinePlace): string | null } | null;
  open(botId: string, title: string): string | undefined;
  /** Removes a thread nobody wrote in. */
  discard(botId: string, threadId: string): void;
}

const NOT_ONE = "That is not an open thread of this automation's bot that this conversation can see. Use a thread_id from list_threads, or here, own or main.";
const TEAM_CHOICE = "On a team, an automation reports either to the person's own chat with this bot or to the bot's shared chat, the same one it was asked for in. Ask from that chat, with results_to here or main.";

const requestedBy = (operation: RoutineRequestOperation): RoutineRequestResultsTo | undefined =>
  operation.action === "create" ? operation.routine.resultsTo : operation.action === "update" ? operation.changes.resultsTo : undefined;

/** Never a title an old results thread has: those are sent back to the main thread. */
export function ownThreadTitle(routineName: string): string {
  return threadTitleFrom(`Reports: ${routineName.replace(/(?:\s*·\s*Results)+$/, "")}`);
}

/** What the card says: null when the change says nothing about it. */
export function resultsToText(operation: RoutineRequestOperation, language: string | undefined): string | null {
  const to = requestedBy(operation);
  if (!to) return null;
  if (to === "main") return serverLine(language, "server.routines.card.reports.main");
  return to === "own" ? serverLine(language, "server.routines.card.reports.own") : serverLine(language, "server.routines.card.reports.thread", { title: redactSecretsInText(to.title) });
}

export type RoutineDestinations = ReturnType<typeof createRoutineDestinations>;

export function createRoutineDestinations(deps: RoutineDestinationDeps) {
  const { store, team } = deps;
  const find = (input: { wanted: string; botId: string; fromThreadId: string; name: string; routine?: Routine }): RoutineRequestResultsTo => {
    const { wanted, botId, fromThreadId, name, routine } = input;
    const refuse = (message: string, status = 409): never => { throw new RoutineDestinationError(message, status); };
    const refusal = deps.refusal(fromThreadId);
    if (refusal) refuse(refusal, 403);
    if (routine && routine.target !== "bot") refuse("A room goal reports in its room.");
    if (routine?.deliver === "brief") refuse("This automation reports in the daily brief. The person can change that on the Automations page.");
    if (routine && deps.outsideWrote(routine.id)) refuse("An outside event set this automation up, so it reports into a chat of its own.", 403);
    if (!team && (wanted === "main" || wanted === "own")) return wanted;
    if (wanted === "own") refuse(TEAM_CHOICE);
    const threadId = wanted === "main" ? deps.mainThread(botId) : wanted === "here" ? fromThreadId : wanted;
    const bot = store.bot(botId);
    const task = bot && !bot.hidden && threadId ? store.taskByThread(botId, threadId) : undefined;
    if (!task || task.routineRunId || task.archivedAt !== undefined || !deps.readableFrom(fromThreadId)(task.threadId)) throw new RoutineDestinationError(NOT_ONE, 404);
    if (legacyResultsThread(name, task)) refuse("That thread is an automation's old results thread, and its reports now go to the bot's main thread. Use own for a thread of its own.");
    if (team) {
      const person = team.privateTo(task.threadId);
      const lives = team.home({ botId, name, sourceThreadId: routine ? routine.sourceThreadId : fromThreadId, resultsThreadId: task.threadId });
      if (person !== lives || (person === null ? task.threadId !== deps.mainThread(botId) : person !== team.privateTo(fromThreadId))) refuse(TEAM_CHOICE);
    }
    return { threadId: task.threadId, title: redactSecretsInText(task.title).slice(0, 200) };
  };
  const context = (operation: RoutineRequestOperation, from: { botId: string; threadId: string }, routines: Pick<RoutineManager, "listRoutines">) => {
    const botId = operation.forBot?.botId ?? from.botId;
    const routine = operation.action === "create" ? undefined : routines.listRoutines().find((candidate) => candidate.id === operation.routineId);
    const name = (operation.action === "create" ? operation.routine.name : operation.action === "update" ? operation.changes.name : undefined) ?? routine?.name ?? "";
    const schedule = operation.action === "create" ? operation.routine.schedule : (operation.action === "update" ? operation.changes.schedule : undefined) ?? routine?.schedule;
    if (schedule?.type === "limit_reset") throw new RoutineDestinationError("An automation that runs when a limit resets carries on in its own conversation, so it takes no results_to.", 409);
    return { botId, routine, name, fromThreadId: from.threadId };
  };
  return {
    /** The destination a request's words name, as the card keeps it. */
    named: (wanted: string, operation: RoutineRequestOperation, from: { botId: string; threadId: string }, routines: Pick<RoutineManager, "listRoutines">): RoutineRequestResultsTo =>
      find({ wanted: wanted.trim(), ...context(operation, from, routines) }),
    /** Applies the change with its destination checked again: the thread can have gone, or changed hands, since the card. */
    apply<T>(payload: Pick<RoutineRequestCardData, "operation" | "botId" | "threadId">, routines: Pick<RoutineManager, "listRoutines">, work: (place: { resultsThreadId?: string | null }) => T): T {
      const to = requestedBy(payload.operation);
      if (!to) return work({});
      const at = context(payload.operation, payload, routines);
      const found = find({ wanted: typeof to === "string" ? to : to.threadId, ...at });
      if (found === "main") return work(payload.operation.action === "create" ? {} : { resultsThreadId: null });
      if (found !== "own") return work({ resultsThreadId: found.threadId });
      const title = ownThreadTitle(at.name), current = at.routine?.resultsThreadId;
      if (current && store.taskByThread(at.botId, current)?.title === title) return work({ resultsThreadId: current });
      const threadId = deps.open(at.botId, title);
      if (!threadId) throw new RoutineDestinationError("Seira could not open a thread for this automation's reports.", 409);
      try {
        return work({ resultsThreadId: threadId });
      } catch (error) {
        deps.discard(at.botId, threadId);
        throw error;
      }
    },
    /** An undone change leaves no empty thread behind. */
    undone(operation: RoutineRequestOperation, botId: string, threadId: string | undefined): void {
      if (requestedBy(operation) === "own" && threadId) deps.discard(operation.forBot?.botId ?? botId, threadId);
    },
  };
}

type RequestError = new (message: string, status?: number) => Error;
const CANNOT = "This server cannot choose where an automation reports.";

function refusedAs<T>(Refusal: RequestError, work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw error instanceof RoutineDestinationError ? new Refusal(error.message, error.status) : error;
  }
}

/** Writes the destination a request names into the operation its card keeps. */
export function nameDestination(Refusal: RequestError, destinations: RoutineDestinations | undefined, operation: RoutineRequestOperation,
  asked: ParsedRoutineProposal, from: { botId: string; threadId: string }, routines: Pick<RoutineManager, "listRoutines">): void {
  const wanted = asked.action === "create" ? asked.routine.resultsTo : asked.action === "update" ? asked.changes.resultsTo : undefined;
  if (wanted === undefined) return;
  if (!destinations) throw new Refusal(CANNOT);
  const resultsTo = refusedAs(Refusal, () => destinations.named(wanted, operation, from, routines));
  if (operation.action === "create") operation.routine.resultsTo = resultsTo;
  else if (operation.action === "update") operation.changes.resultsTo = resultsTo;
}

export function applyPlaced<T>(Refusal: RequestError, destinations: RoutineDestinations | undefined, payload: Pick<RoutineRequestCardData, "operation" | "botId" | "threadId">,
  routines: Pick<RoutineManager, "listRoutines">, work: (place: { resultsThreadId?: string | null }) => T): T {
  if (!changesResultsTo(payload.operation)) return work({});
  if (!destinations) throw new Refusal(CANNOT);
  return refusedAs(Refusal, () => destinations.apply(payload, routines, work));
}

export const changesResultsTo = (operation: RoutineRequestOperation): boolean => requestedBy(operation) !== undefined;

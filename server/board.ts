import type { Audience } from "./audience.ts";
import { withGoalCards } from "./board-goals.ts";
import type { BoardClosure } from "./board-closed.ts";
import type { RoutineRunRef } from "./bot-visibility.ts";
import type { Routine } from "./routines.ts";
import type { Todo } from "../shared/todo.ts";
import { isClientCancellation } from "../shared/client-cancel.ts";
import { replaceUntilStable } from "../shared/replace-until-stable.ts";
import type { Message } from "./store.ts";
import { readyQueue, todoVisible } from "./todos.ts";
import { waitFailing } from "./waits.ts";
import { upcomingRunsOf } from "./routine-due.ts";
import { runWaitsOnPerson } from "./routine-person-wait.ts";
import {
  BOARD_COMING_UP_MAX, BOARD_COMING_UP_MS, BOARD_DONE_MAX, BOARD_DONE_WINDOW_MS, BOARD_IDLE_DONE_MS,
  BOARD_STATUS_CHARS, BOARD_STUCK_MS, BOARD_TITLE_CHARS,
  type BoardCard, type BoardColumn, type BoardComingUp, type BoardRunNow, type BoardView,
} from "../shared/board.ts";

export interface HandoffRow {
  id: string;
  /** The turn that its chain of hand-offs started from; its own id when it is that turn. */
  rootId: string;
  parentId?: string;
  /** On a root: the message that its turn answers. Its `text` can hold instructions around it. */
  asked?: string;
  /** On a root: the goal run that this turn is a step of. */
  goalRunId?: string;
  threadId: string;
  groupId?: string;
  botId: string;
  text: string;
  createdAt: number;
  status: "source" | "queued" | "running" | "waiting" | "resume" | "completed" | "failed" | "cancelled";
  result: string;
  startedAt?: number;
  lastProgressAt?: number;
  mode: "work" | "consult" | "notify";
  statusOnly?: boolean;
  outcomeDetail?: string;
  question?: string;
  decide?: unknown;
  /** While it has not started: the hand-offs that must be done first. */
  waitsFor?: readonly string[];
}

interface ThreadRow {
  threadId: string;
  title: string;
  createdAt: number;
  updatedAt?: number;
  activity?: string;
  routineRunId?: string;
  archivedAt?: number;
  closedBy?: { at: number };
  tracked?: true;
  waitingForTeammates?: boolean;
  /** Set only while the conversation is snoozed. */
  snoozedUntil?: number;
}

interface RunRow extends RoutineRunRef {
  id: string;
  routineId: string;
  routineName: string;
  botId: string;
  groupId?: string;
  status: "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "missed";
  threadId?: string;
  scheduledFor: number;
  startedAt?: number;
  finishedAt?: number;
  retryAt?: number;
  waitingSince?: number;
  attention?: string;
  error?: string;
}

export interface BoardSources {
  handoffs(from: number): readonly HandoffRow[];
  /** One row by its id, also when it ended before the Board's window. Only a view with goals asks for it. */
  handoff?: (id: string) => HandoffRow | undefined;
  /** What a goal run is for, which bot leads it and how it stands. Only a view with goals asks for it. */
  goalRun?: (threadId: string, runId: string) => { goal: string; coordinatorBotId: string; status: string } | undefined;
  threads: ReadonlyArray<{ botId: string; task: ThreadRow }>;
  runs(from: number): readonly RunRow[];
  closed?: (cardId: string) => BoardClosure | undefined;
  /** When this bot finished what a person wrote in the conversation after `since`; undefined when it did not. */
  carriedOn?: (threadId: string, botId: string, since: number) => number | undefined;
  /** The conversations where a bot still waits for a page, a file or a program, with the failed checks in a row. */
  openWaits?: () => readonly { threadId: string; errors: number }[];
  /** The bot's newest words in a conversation. Only `withStatusLines` asks for them. */
  progress?: (threadId: string) => string | undefined;
  /** The todos and the bot picker (null: nobody hands out open todos, so they wait for the person). */
  todos?: () => { todos: ReadonlyArray<Todo & { audience?: Audience }>; picker: string | null };
  /** The routines, for Coming up. Absent: the view has no Coming up. */
  routines?: () => readonly RoutineRow[];
  /** Whether this routine still exists and a run of it ever started. Absent: only the runs in the Board's window tell. */
  routineRan?: (routineId: string) => boolean;
}

type RoutineRow = RoutineRunRef & Pick<Routine, "id" | "name" | "botId" | "enabled" | "schedule" | "nextRunAt" | "createdAt"> &
  Partial<Pick<Routine, "groupId" | "workflowId">>;

export interface BoardViewer {
  thread(threadId: string): boolean;
  bot(botId: string): boolean;
  audience(audience: Audience): boolean;
  routine(run: RoutineRunRef): boolean;
  /** Whether the person a todo works for lets this viewer read it (on a personal Cloud a guest reads only their own).
   * Absent: yes. */
  todo?(todoId: string): boolean;
}

const BRIEF_CHARS = 2000;
const TEXT_CHARS = 500;
/** What a bot does in a conversation while its work goes on: a turn, or a pause until the computer is free. */
const BUSY: ReadonlySet<string> = new Set(["working", "no-signal", "parked.computer"]);
const COLUMNS: readonly BoardColumn[] = ["todo", "working", "needs-you", "done"];

export function plain(text: string, limit: number): string {
  const line = text.replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
}

function plainLine(text: string, limit: number): string {
  const first = text.split("\n").map((line) => line.replace(/^[\s#>]+/, "").trim()).find((line) => line !== "") ?? "";
  return plain(first, limit);
}
export const plainTitle = (text: string): string => plainLine(text, BOARD_TITLE_CHARS);

export function handoffCards(rows: readonly HandoffRow[], viewer: Pick<BoardViewer, "thread" | "bot">): BoardCard[] {
  const botOf = new Map(rows.map((row) => [row.id, row.botId]));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const cards: BoardCard[] = [];
  // Security invariant: an earlier hand-off that the viewer may not see is not named.
  const lostTitles = (ids: readonly string[]): string[] => ids.flatMap((id) => byId.get(id) ?? [])
    .filter((earlier) => (earlier.status === "failed" || earlier.status === "cancelled") && viewer.thread(earlier.threadId)).map((earlier) => plainTitle(earlier.text));
  for (const row of rows) {
    if (!row.parentId || row.status === "source" || row.status === "cancelled" || row.mode === "notify" || row.statusOnly) continue;
    if (!viewer.thread(row.threadId)) continue;
    const fromBot = botOf.get(row.parentId);
    const base = {
      id: `handoff:${row.id}`, kind: "handoff" as const, title: plainTitle(row.text), botId: row.botId, threadId: row.threadId,
      ...(row.groupId ? { groupId: row.groupId } : {}),
      ...(fromBot && viewer.bot(fromBot) ? { fromBotId: fromBot } : {}),
      brief: row.text.length > BRIEF_CHARS ? `${row.text.slice(0, BRIEF_CHARS - 1)}…` : row.text,
      // Security invariant: an earlier hand-off that the viewer may not see is not named.
      ...(row.waitsFor ? { waitsFor: row.waitsFor.filter((id) => ((earlier) => earlier && earlier.status !== "completed" && viewer.thread(earlier.threadId))(byId.get(id))).map((id) => `handoff:${id}`) } : {}),
      createdAt: row.createdAt, updatedAt: row.lastProgressAt ?? row.startedAt ?? row.createdAt,
    };
    if (row.status === "queued") cards.push({ ...base, column: "todo", state: "queued", group: "next" });
    else if (row.status === "running" || row.status === "resume") cards.push({ ...base, column: "working", state: "running" });
    else if (row.status === "waiting") {
      const asksPerson = Boolean(row.question) && !row.decide;
      cards.push(asksPerson
        ? { ...base, column: "needs-you", state: "needs-input", question: row.question!, ...(row.waitsFor ? { notDone: lostTitles(row.waitsFor) } : {}) }
        : { ...base, column: "working", state: "waiting-teammate" });
    } else if (row.status === "failed") {
      const error = plain(row.outcomeDetail || row.result, TEXT_CHARS);
      cards.push({ ...base, column: "needs-you", state: "failed", ...(error ? { error } : {}) });
    } else if (row.status === "completed") cards.push({ ...base, column: "done", state: "completed", result: row.result });
  }
  return cards;
}

/** How many of a conversation's newest rows `latestProgress` needs. */
export const PROGRESS_ROWS = 40;

/** The bot's newest words since the person last wrote, on the branch that the conversation shows. */
export function latestProgress(tail: { messages: readonly Message[]; activeLeafId: string | null }): string | undefined {
  const byId = new Map(tail.messages.map((row) => [row.id, row]));
  for (let row = byId.get(tail.activeLeafId ?? ""); row; row = byId.get(row.parentId ?? "")) {
    if (row.aside) continue;
    if (row.role === "user") return undefined;
    // A notice about a wait and a teammate's words are not this bot's progress.
    if (row.kind !== "text" || !row.text || row.wait || row.from || row.relay || row.inbox || isClientCancellation(row.text)) continue;
    const words = plainLine(replaceUntilStable(row.text, /<!--[\s\S]*?-->/g, ""), BOARD_STATUS_CHARS);
    if (words) return words;
  }
  return undefined;
}

/** A tracked conversation is a card until it rests in Done. One that is not tracked is a card only while it waits on the
 * person, so that the Board's number stays the Inbox's. */
function threadCards(sources: BoardSources["threads"], taken: ReadonlySet<string>, viewer: BoardViewer): BoardCard[] {
  const cards: BoardCard[] = [];
  for (const { botId, task } of sources) {
    if (taken.has(task.threadId) || task.routineRunId || task.archivedAt !== undefined) continue;
    if (!viewer.thread(task.threadId)) continue;
    const updatedAt = task.updatedAt ?? task.createdAt;
    const base = { id: `thread:${task.threadId}`, kind: "thread" as const, title: plainTitle(task.title), botId, threadId: task.threadId, createdAt: task.createdAt };
    if (task.activity === "waiting-on-you") cards.push({ ...base, column: "needs-you", state: "waiting-on-you", ...(task.tracked === true ? {} : { untracked: true as const }), updatedAt });
    else if (task.tracked !== true) continue;
    else if (task.activity && BUSY.has(task.activity)) cards.push({ ...base, column: "working", state: "running", updatedAt });
    else if (task.waitingForTeammates) cards.push({ ...base, column: "working", state: "waiting-teammate", updatedAt });
    else if (task.closedBy) cards.push({ ...base, column: "done", state: "closed", updatedAt: task.closedBy.at });
    else cards.push({ ...base, column: "working", state: "running", idle: true, updatedAt });
  }
  return cards;
}

/** The conversation where the person answers a waiting run: a workflow step of another bot asks in one of its own. */
function askingThread(run: RunRow, waiting: ReadonlyMap<string, string>): { threadId: string; botId: string } | undefined {
  const steps = run.stepThreads && typeof run.stepThreads === "object" ? Object.keys(run.stepThreads) : [];
  const threadId = [...(run.threadId ? [run.threadId] : []), ...steps].find((id) => waiting.has(id));
  return threadId === undefined ? undefined : { threadId, botId: waiting.get(threadId)! };
}

/** `waiting` names the bot of each conversation that waits on the person. */
function runCards<Run extends RunRow>(runs: readonly Run[], viewer: { routine(run: Run): boolean }, waiting: ReadonlyMap<string, string> = new Map()): BoardCard[] {
  const cards: BoardCard[] = [];
  for (const run of runs) {
    const waits = runWaitsOnPerson(run);
    if ((!waits && run.status !== "failed") || !viewer.routine(run)) continue;
    const base = {
      id: `routine:${run.id}`, kind: "routine" as const, title: plainTitle(run.routineName), botId: run.botId, routineId: run.routineId,
      ...(run.threadId ? { threadId: run.threadId } : {}), ...(run.groupId ? { groupId: run.groupId } : {}),
      createdAt: run.scheduledFor, updatedAt: (waits ? run.waitingSince : run.finishedAt) ?? run.startedAt ?? run.scheduledFor,
    };
    if (waits) { cards.push({ ...base, ...askingThread(run, waiting), column: "needs-you", state: "waiting-on-you" }); continue; }
    const error = plain(run.error ?? "", TEXT_CHARS);
    cards.push({ ...base, column: "needs-you", state: "failed", ...(error ? { error } : {}) });
  }
  return cards;
}

function runsNow(runs: readonly RunRow[], viewer: Pick<BoardViewer, "routine">): BoardRunNow[] {
  const going: BoardRunNow[] = [];
  for (const run of runs) {
    const queued = run.status === "queued";
    if (!queued && run.status !== "running" && !(run.status === "waiting" && !runWaitsOnPerson(run))) continue;
    if (!viewer.routine(run)) continue;
    going.push({
      runId: run.id, routineId: run.routineId, name: plainTitle(run.routineName), botId: run.botId,
      ...(run.groupId ? { groupId: run.groupId } : {}), ...(run.threadId ? { threadId: run.threadId } : {}),
      state: queued ? "queued" : "running", at: (queued ? run.retryAt : run.startedAt) ?? run.scheduledFor,
    });
  }
  return going.sort((a, b) => Number(a.state === "queued") - Number(b.state === "queued") || a.at - b.at || (a.runId < b.runId ? -1 : 1));
}

function todoCards(source: NonNullable<BoardSources["todos"]>, viewer: BoardViewer, now: number, routineRan: (routineId: string) => boolean): BoardCard[] {
  const { picker, ...all } = source();
  const shown = (todo: Todo & { audience?: Audience }) => todoVisible(todo, viewer) && (!viewer.todo || viewer.todo(todo.id));
  const todos = all.todos.filter(shown);
  const ready = new Set<string>();
  const place = new Map<string, number>();
  for (const botId of new Set(todos.map((todo) => todo.botId).filter((id): id is string => Boolean(id)))) {
    // Readiness looks at every todo; a place in the queue counts only the todos the viewer sees.
    readyQueue(all.todos, botId, now).filter(shown).forEach((todo, index) => { ready.add(todo.id); place.set(todo.id, index + 1); });
  }
  const cards: BoardCard[] = [];
  for (const todo of todos) {
    if (todo.routineId && todo.status === "queued" && routineRan(todo.routineId)) continue;
    const base = {
      id: `todo:${todo.id}`, kind: "todo" as const, todoId: todo.id, title: plainTitle(todo.title), botId: todo.botId ?? "",
      ...(todo.madeBy.kind === "bot" && viewer.bot(todo.madeBy.botId) ? { fromBotId: todo.madeBy.botId } : {}),
      ...(todo.threadId ? { threadId: todo.threadId } : {}), ...(todo.routineId ? { routineId: todo.routineId } : {}),
      createdAt: todo.createdAt, updatedAt: todo.updatedAt,
    };
    if (todo.status === "open") {
      cards.push(picker
        ? { ...base, column: "todo", state: "open", group: "open" }
        : { ...base, column: "todo", state: "unassigned", group: "open" });
    } else if (todo.status === "queued") {
      if (ready.has(todo.id)) cards.push({ ...base, column: "todo", state: "queued", group: "next", place: place.get(todo.id)! });
      else cards.push({ ...base, column: "todo", state: "scheduled", group: "scheduled" });
    } else if (todo.status === "working") cards.push({ ...base, column: "working", state: "running" });
    else if (todo.status === "needs-you") {
      if (todo.stuck === "unassigned" || todo.stuck === "unread") cards.push({ ...base, column: "todo", state: "unassigned", group: "open" });
      else if (todo.question) cards.push({ ...base, column: "needs-you", state: "needs-input", question: todo.question });
      else cards.push({ ...base, column: "needs-you", state: "waiting-on-you" });
    } else {
      const result = todo.result ? { result: todo.result } : {};
      cards.push(todo.closedBy
        ? { ...base, column: "done", state: "closed", closedBy: todo.closedBy, ...result, updatedAt: todo.finishedAt ?? todo.updatedAt }
        : { ...base, column: "done", state: "completed", ...result, updatedAt: todo.finishedAt ?? todo.updatedAt });
    }
  }
  return cards;
}

interface Rest {
  handoffs: readonly HandoffRow[];
  handoff(id: string): HandoffRow | undefined;
  /** Whether the viewer may see this conversation. */
  sees(threadId: string): boolean;
  /** Whether a bot waits in this conversation for something that it can still check. */
  healthyWait(threadId: string): boolean;
  openWait(threadId: string): boolean;
  asksPerson(threadId: string): boolean;
  snoozed(threadId: string): boolean;
}

/** The work that a conversation handed out, and what that work handed out in turn. A turn that ended before the Board's
 * window is not in `handoffs`, though work under it can still be open, so each step up is also looked up by its id. */
function handedOut({ handoffs, handoff }: Rest, threadId: string): HandoffRow[] {
  const byId = new Map(handoffs.map((row) => [row.id, row]));
  const under = (row: HandoffRow): boolean => {
    const seen = new Set([row.id]);
    for (let id = row.parentId; id && !seen.has(id);) {
      seen.add(id);
      const above = byId.get(id) ?? handoff(id);
      if (above?.threadId === threadId) return true;
      id = above?.parentId;
    }
    return false;
  };
  return handoffs.filter((row) => row.threadId !== threadId && under(row));
}

const HANDOFF_OVER: ReadonlySet<HandoffRow["status"]> = new Set(["completed", "failed", "cancelled"]);

/** A tracked conversation that made no progress for a day goes to Needs you. It stays when something healthy holds it: a
 * wait, a snooze, or a teammate who works, waits, or already asks the person. */
function stalled(card: BoardCard, rest: Rest, now: number): BoardCard {
  const { threadId } = card;
  if (card.kind !== "thread" || card.column !== "working" || !threadId || now - card.updatedAt < BOARD_STUCK_MS) return card;
  if (rest.snoozed(threadId) || rest.healthyWait(threadId)) return card;
  const work = handedOut(rest, threadId);
  // A hand-off completes with its bot's turn, while a wait that the turn made stays open.
  const held = (row: HandoffRow) => rest.healthyWait(row.threadId)
    || (!HANDOFF_OVER.has(row.status) && ((row.status === "waiting" && Boolean(row.question) && !row.decide) || rest.asksPerson(row.threadId)));
  if (work.some(held)) return card;
  const movedAt = (rows: readonly HandoffRow[]) => Math.max(card.updatedAt, ...rows.map((row) => row.lastProgressAt ?? row.startedAt ?? row.createdAt));
  if (now - movedAt(work) < BOARD_STUCK_MS || (card.idle && !rest.openWait(threadId) && now - card.updatedAt >= BOARD_IDLE_DONE_MS)) return card;
  // Security invariant: the card gives no time of work that the viewer may not see.
  const updatedAt = movedAt(work.filter((row) => rest.sees(row.threadId)));
  const stuck: BoardCard = { ...card, column: "needs-you", state: "waiting-on-you", stuck: true, updatedAt };
  delete stuck.idle;
  return stuck;
}

/** After three days without a message an idle conversation rests in Done, unless its bot still waits for something. */
function rested(card: BoardCard, rest: Rest, now: number): BoardCard {
  if (!card.idle || now - card.updatedAt < BOARD_IDLE_DONE_MS || (card.threadId && rest.openWait(card.threadId))) return card;
  const done: BoardCard = { ...card, column: "done", state: "completed", rested: true, updatedAt: card.updatedAt + BOARD_IDLE_DONE_MS };
  delete done.idle;
  return done;
}

/** Failed work is done once its person went on in its conversation and the bot finished that. */
function withRecovery(card: BoardCard, carriedOn: BoardSources["carriedOn"]): BoardCard {
  if (card.state !== "failed" || !card.threadId) return card;
  const at = carriedOn?.(card.threadId, card.botId, card.updatedAt);
  if (at === undefined) return card;
  const done: BoardCard = { ...card, column: "done", state: "completed", updatedAt: at };
  delete done.error;
  return done;
}

function withClosure(card: BoardCard, closed: BoardSources["closed"]): BoardCard {
  // A conversation closed by hand stays in Done when its bot goes idle; only a newer message brings it back.
  if (card.column !== "needs-you" && !card.idle) return card;
  const closure = closed?.(card.id);
  if (!closure || closure.at < card.updatedAt) return card;
  const moved: BoardCard = { ...card, column: "done", state: "closed", updatedAt: closure.at, closedBy: closure.by };
  delete moved.question;
  delete moved.idle;
  delete moved.stuck;
  if (closure.reason) moved.closedReason = closure.reason;
  return moved;
}

/** A bot may move a card to Done when the work is its own or it handed the work over. A Chief of Staff may also close a
 * teammate's card: any card off a Team Cloud, and on one only a card of a bot in its own non-empty section. */
export function botMayClose(
  card: Pick<BoardCard, "botId" | "fromBotId">,
  bot: { id: string; chiefOfStaff?: boolean; section?: string },
  cardBot: { section?: string } | undefined,
  teamCloud: boolean,
): boolean {
  if (card.botId === bot.id || card.fromBotId === bot.id) return true;
  if (bot.chiefOfStaff !== true) return false;
  if (!teamCloud) return true;
  const section = bot.section?.trim();
  return Boolean(section) && cardBot?.section?.trim() === section;
}

function comingUp(routines: readonly RoutineRow[], runs: readonly RunRow[], viewer: BoardViewer, now: number): Pick<BoardView, "comingUp" | "comingUpMore"> {
  const upcoming = upcomingRunsOf(routines.filter((routine) => viewer.routine(routine)), runs, now, BOARD_COMING_UP_MS);
  return {
    comingUp: upcoming.slice(0, BOARD_COMING_UP_MAX).map(({ at, routine }): BoardComingUp => ({
      routineId: routine.id, name: plainTitle(routine.name), botId: routine.botId, ...(routine.groupId ? { groupId: routine.groupId } : {}), at,
    })),
    comingUpMore: Math.max(0, upcoming.length - BOARD_COMING_UP_MAX),
  };
}

/** The failed hand-offs and routine runs still on the Board's Needs you column: not moved to Done, not carried on, and not older than
 * BOARD_DONE_WINDOW_MS. */
export function failedWork<Run extends RunRow>(
  sources: Pick<BoardSources, "handoffs" | "closed" | "carriedOn"> & { runs(from: number): readonly Run[] },
  viewer: Pick<BoardViewer, "thread" | "bot"> & { routine(run: Run): boolean },
  now = Date.now(),
): BoardCard[] {
  const cutoff = now - BOARD_DONE_WINDOW_MS;
  return [...handoffCards(sources.handoffs(cutoff), viewer), ...runCards(sources.runs(cutoff), viewer)]
    .map((card) => withRecovery(withClosure(card, sources.closed), sources.carriedOn))
    .filter((card) => card.state === "failed" && card.updatedAt >= cutoff);
}

/** The conversations, todos and routine runs that wait on the person in the Needs you column. Its other cards, failed
 * hand-offs and failed runs, have lists of their own. */
export const waitingCards = (view: BoardView): BoardCard[] =>
  view.cards.filter((card) => card.column === "needs-you" && (card.kind === "thread" || card.kind === "todo" || (card.kind === "routine" && card.state === "waiting-on-you")));

/** The view with the bot's newest words on each conversation card, and on the goal that the conversation is a part of. It
 * reads each conversation, so only a view that a person looks at gets them. */
export function withStatusLines(view: BoardView, progress: BoardSources["progress"]): BoardView {
  const ofGoal = new Map<string, string>();
  const cards = view.cards.map((card) => {
    const statusLine = card.kind === "thread" && card.threadId ? progress?.(card.threadId) : undefined;
    if (statusLine && card.parentCardId) ofGoal.set(card.parentCardId, statusLine);
    return statusLine ? { ...card, statusLine } : card;
  });
  return { ...view, cards: cards.map((card) => (card.kind === "goal" && !card.statusLine && ofGoal.has(card.id) ? { ...card, statusLine: ofGoal.get(card.id)! } : card)) };
}

/** `goals` puts the hand-offs of one goal under a parent card (board-goals.ts). An app that does not ask gets every
 * hand-off as a card of its own and no parent. */
export function boardView(sources: BoardSources, viewer: BoardViewer, now = Date.now(), options: { goals?: boolean } = {}): BoardView {
  const runs = sources.runs(now - BOARD_DONE_WINDOW_MS);
  const rows = sources.handoffs(now - BOARD_DONE_WINDOW_MS);
  const handoffs = handoffCards(rows, viewer);
  const routineRan = (routineId: string) => sources.routineRan?.(routineId) ?? runs.some((run) => run.routineId === routineId && run.startedAt !== undefined);
  const waiting = new Map(sources.threads.filter(({ task }) => task.activity === "waiting-on-you").map(({ botId, task }) => [task.threadId, botId]));
  const taken = new Set<string>();
  for (const card of handoffs) if (card.threadId) taken.add(card.threadId);
  for (const run of runs) if (run.threadId) taken.add(run.threadId);
  const todos = sources.todos ? todoCards(sources.todos, viewer, now, routineRan) : [];
  for (const card of todos) if (card.threadId) taken.add(card.threadId);
  const cutoff = now - BOARD_DONE_WINDOW_MS;
  const waits = sources.openWaits?.() ?? [];
  const openWaits = new Set(waits.map(({ threadId }) => threadId));
  const healthyWaits = new Set(waits.filter((wait) => !waitFailing(wait)).map(({ threadId }) => threadId));
  const snoozed = new Set(sources.threads.filter(({ task }) => task.snoozedUntil !== undefined).map(({ task }) => task.threadId));
  const rest: Rest = {
    handoffs: rows, handoff: (id) => sources.handoff?.(id), sees: (id) => viewer.thread(id), openWait: (id) => openWaits.has(id), healthyWait: (id) => healthyWaits.has(id),
    asksPerson: (id) => waiting.has(id), snoozed: (id) => snoozed.has(id),
  };
  const recent = [...handoffs, ...threadCards(sources.threads, taken, viewer), ...runCards(runs, viewer, waiting)]
    .map((card) => rested(withRecovery(withClosure(stalled(card, rest, now), sources.closed), sources.carriedOn), rest, now))
    .concat(todos)
    .filter((card) => (card.column !== "done" && card.state !== "failed") || card.updatedAt >= cutoff);
  const shown = options.goals ? withGoalCards(recent, rows, sources, viewer) : recent;
  const newestFirst = (column: BoardColumn) => shown.filter((card) => card.column === column).sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1));
  // A part of a goal takes no place in Done: it stays as long as its parent does.
  const dropped = new Set(newestFirst("done").filter((card) => !card.parentCardId).slice(BOARD_DONE_MAX).map((card) => card.id));
  const cards: BoardCard[] = [];
  const seen = new Set<string>();
  for (const column of COLUMNS) {
    for (const card of newestFirst(column)) {
      if (dropped.has(card.parentCardId ?? card.id)) continue;
      if (seen.has(card.id)) continue;
      seen.add(card.id);
      cards.push(card);
    }
  }
  return { cards, runsNow: runsNow(runs, viewer), ...(sources.routines ? comingUp(sources.routines(), runs, viewer, now) : {}) };
}

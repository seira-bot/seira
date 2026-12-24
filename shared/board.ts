// The Board page's wire shape: every piece of work the person's bots have
// open or finished lately, one card each, in four fixed columns.

/** Bots move cards between columns; a person never drops a card into "needs-you". */
export type BoardColumn = "todo" | "working" | "needs-you" | "done";

/** handoff: one bot handed work to another. thread: a conversation tracked as work, or one that waits on the person.
 * routine: one run of an automation that failed or waits on the person. todo: a todo (shared/todo.ts). goal: the parent of the hand-offs
 * of one goal, only in a view that was asked for with goals. */
export type BoardCardKind = "handoff" | "thread" | "routine" | "todo" | "goal";

/** queued: waits for its bot. running: its bot works on it. waiting-teammate: it waits on another bot.
 * needs-input: its bot asked the person a question. waiting-on-you: a conversation waits on the person.
 * failed: it ran into a problem. completed: it finished. closed: the bot closed the conversation, or a person or a bot
 * moved the card to Done. open: a todo waits for the bot picker. scheduled: a todo waits for its time or for another
 * todo. unassigned: a todo has no bot and nobody will pick one. */
export type BoardCardState =
  | "queued" | "running" | "waiting-teammate" | "needs-input" | "waiting-on-you" | "failed" | "completed" | "closed"
  | "open" | "scheduled" | "unassigned";

/** Where a To do card sits: Open (no bot yet), Up next, or Scheduled. */
export type BoardTodoGroup = "open" | "next" | "scheduled";

export interface BoardCard {
  /** Stable across reads: `handoff:<assignment id>`, `thread:<thread id>`, `routine:<run id>`, `todo:<todo id>` or
   * `goal:<goal run id, or the id of the turn that the hand-offs started from>`. */
  id: string;
  kind: BoardCardKind;
  column: BoardColumn;
  state: BoardCardState;
  /** Plain text, at most BOARD_TITLE_CHARS. Empty when the conversation has no title yet. */
  title: string;
  /** The bot that does the work, or that leads the goal. Empty for an open todo, and for a goal whose bot the viewer may
   * not see. */
  botId: string;
  /** The todo's id, for a todo card; the full todo comes from GET /api/todos. */
  todoId?: string;
  /** Set on every To do card. */
  group?: BoardTodoGroup;
  /** 1-based place in the bot's Up next, for a todo in the "next" group. */
  place?: number;
  /** The conversation to open; absent for a routine run that never reached one. */
  threadId?: string;
  /** Set when the work happens in a group chat. */
  groupId?: string;
  /** The bot that handed this work over. */
  fromBotId?: string;
  routineId?: string;
  /** The bot's question, when the state is needs-input. */
  question?: string;
  /** On a hand-off that has not started: the cards (`handoff:<assignment id>`) of the earlier hand-offs that must be done
   * first and are not, of those that the viewer may see. With the state needs-input, one of them failed or was stopped, and
   * a person starts this one (a move to Working) or closes it (a move to Done). */
  waitsFor?: string[];
  /** On a hand-off that waits for the person because earlier work was not done: the titles of that work, of what the
   * viewer may see. One can be empty, like `title`. Absent from an older server. */
  notDone?: string[];
  /** The failure's own words, when the state is failed. */
  error?: string;
  /** What was asked for, for a handoff. */
  brief?: string;
  /** The bot's result, when the state is completed. */
  result?: string;
  /** A tracked conversation in Working whose bot does nothing now. Its state is still `running`, for an older app. */
  idle?: true;
  /** A tracked conversation that made no progress for BOARD_STUCK_MS; `updatedAt` is when it last did. It is in Needs you,
   * and its state is `waiting-on-you`, for an older app. */
  stuck?: true;
  /** A conversation in Done only because it had no message for BOARD_IDLE_DONE_MS: nobody finished or closed it.
   * `updatedAt` is that long after its last message. Absent from an older server. */
  rested?: true;
  /** A conversation that is on the Board only because it waits on the person: nobody tracks it as work. */
  untracked?: true;
  /** The goal card that this card is a part of. The app shows it there, not as a card of its own. */
  parentCardId?: string;
  /** On a goal card: how many of its hand-offs are done, of those that the viewer may see. */
  children?: { done: number; total: number };
  /** The bot's newest words since the person last wrote, for a conversation; for a goal, the question or the failure of
   * the part that needs the person, else the words of its conversation. Plain text, at most BOARD_STATUS_CHARS. */
  statusLine?: string;
  /** Who moved the card to Done, when the state is closed that way. */
  closedBy?: { kind: "person"; name: string } | { kind: "bot"; botId: string };
  /** Why it was closed, at most BOARD_CLOSE_REASON_CHARS. */
  closedReason?: string;
  createdAt: number;
  /** Cards in a column are newest first by this time. */
  updatedAt: number;
}

/** A routine run that is going now, or that waits for its turn. */
export interface BoardRunNow {
  runId: string;
  routineId: string;
  /** Plain text, at most BOARD_TITLE_CHARS. */
  name: string;
  botId: string;
  /** Set when the routine runs in a group chat. */
  groupId?: string;
  /** The conversation to open; absent until the run has one. */
  threadId?: string;
  /** queued: its time came, and it waits for its bot or for another try. */
  state: "running" | "queued";
  /** When it started, or when a queued run was due. */
  at: number;
}

/** One planned routine run, as the automations calendar shows it. */
export interface BoardComingUp {
  routineId: string;
  /** Plain text, at most BOARD_TITLE_CHARS. */
  name: string;
  botId: string;
  /** Set when the routine runs in a group chat. */
  groupId?: string;
  at: number;
}

export interface BoardView {
  cards: BoardCard[];
  /** The next BOARD_COMING_UP_MAX planned routine runs within BOARD_COMING_UP_MS, soonest first. Absent from an older
   * server. */
  comingUp?: BoardComingUp[];
  /** How many more planned runs fall within BOARD_COMING_UP_MS. */
  comingUpMore?: number;
  /** The routine runs that are going now, running ones first, oldest first. They are not in `cards`: a run is a card only
   * when it failed or waits on the person. Absent from an older server. */
  runsNow?: BoardRunNow[];
}

export const BOARD_TITLE_CHARS = 120;
export const BOARD_STATUS_CHARS = 160;
export const BOARD_CLOSE_REASON_CHARS = 200;
/** Finished and failed work older than this leaves the Board. */
export const BOARD_DONE_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** A tracked conversation with nothing open moves to Done after this long without a message. */
export const BOARD_IDLE_DONE_MS = 3 * 24 * 60 * 60_000;
/** A tracked conversation in Working is stuck after this long without progress. */
export const BOARD_STUCK_MS = 24 * 60 * 60_000;
/** The Done column keeps at most this many cards, newest first. */
export const BOARD_DONE_MAX = 100;
/** Coming up looks this far ahead. */
export const BOARD_COMING_UP_MS = 24 * 60 * 60_000;
/** Coming up lists at most this many runs; the rest are counted in `comingUpMore`. */
export const BOARD_COMING_UP_MAX = 3;

// The Today page's wire shape: what a person's bots finished in a window,
// what only the person can unblock, and an estimate of the time it saved.
import type { PlaceRow } from "./place-view.ts";
import type { OutcomeCategory, OutcomeCounts } from "./today-outcomes.ts";
import type { RoutineRunTrigger } from "./routines.ts";
import type { ServerTextParams } from "./server-text.ts";
import type { TrialCreditRefusal } from "./trial-credit.ts";

/** Who opened a piece of work: a schedule, a webhook, another bot, a call
 * through the API, a message relayed from another app, or the person. */
export type TodayStarter = RoutineRunTrigger | "bot" | "api" | "relay" | "person";

export interface TodayLine {
  /** Stable within a report: a digest message id or a routine run id. */
  id: string;
  at: number;
  botId: string;
  /** Absent when the work never reached a conversation (a missed run). */
  threadId?: string;
  routineId?: string;
  /** A routine's name, or the first sentence of the bot's last reply. */
  title: string;
  ok: boolean;
  /** The failure's own words, when the work failed. */
  error?: string;
  startedBy?: TodayStarter;
  outcomes: OutcomeCounts;
}

/** One thing that waits on the person. Each kind has exactly one next action in the clients. */
export type NeedsYouItem =
  | { kind: "signed-out"; id: string; at: number; instanceId: string; botIds: string[]; threadId?: string }
  | { kind: "usage-limit"; id: string; at: number; instanceId?: string; botIds: string[]; threadId: string; text: string;
      /** `text` as the failed turn's `chat.notice.*` key and params, when its cause had one. */
      textCode?: string; textParams?: ServerTextParams }
  | { kind: "out-of-credit"; id: string; at: number; credit: TrialCreditRefusal; botIds: string[]; threadId: string }
  | { kind: "connection"; id: string; at: number; app: string; botIds: string[]; threadId: string; text: string }
  | { kind: "place"; id: string; at: number; place: PlaceRow; botIds: string[]; threadId: string }
  /** A question, an approval, or a conversation or todo that waits on the person. `id` is the ask's message id, or the
   * Board card's id when no ask is open there. */
  | { kind: "question"; id: string; at: number; botId: string; threadId: string; text: string }
  /** Work one bot handed to another that failed; `id` is its Board card's id, `text` what was asked for and `error` the
   * failure's own words. It goes once the card moves to Done, or once the bot finishes what a person wrote there after it. */
  | { kind: "failed-handoff"; id: string; at: number; botId: string; threadId: string; text: string; error?: string }
  /** A routine run that failed; `id` is its Board card's id and `text` the routine's name. It goes as the hand-off's does. */
  | { kind: "failed-run"; id: string; at: number; botId: string; routineId: string; threadId?: string; text: string; error?: string }
  /** Tracked work with no progress for BOARD_STUCK_MS; `id` is its Board card's id, `at` when it last moved and `text` its
   * title. It goes once the conversation moves again, or its card moves to Done. */
  | { kind: "stuck"; id: string; at: number; botId: string; threadId: string; text: string }
  /** On a Team Cloud: a teammate tagged this person, or a bot passed them a message. `from` names who, and `fromEmail`
   * is that teammate's address when a person (not a bot) sent it; `messageId` is the line to open. It goes once they
   * open that conversation or write in it. Off a team: news that asks for a decision, with `decision` set. */
  | { kind: "message"; id: string; at: number; botId: string; threadId: string; messageId?: string; from: string; fromEmail?: string; text: string; decision?: true };

/** Whether an item counts as needing the person. A message is for their information unless it asks for a decision. */
export const countsAsNeed = (item: NeedsYouItem): boolean => item.kind !== "message" || item.decision === true;

export interface TodayReport {
  since: number;
  until: number;
  /** Categories with at least one finished outcome, in OUTCOME_CATEGORIES order. */
  tiles: Array<{ category: OutcomeCategory; count: number }>;
  minutesSaved: number;
  /** Routine runs (scheduled, webhook, manual and startup) that finished in the window. */
  routines: { ok: number; failed: number };
  needsYou: NeedsYouItem[];
  /** Newest first, at most TODAY_MAX_LINES. */
  lines: TodayLine[];
  /** Finished lines left out past TODAY_MAX_LINES. */
  moreLines: number;
  /** Routines the viewer can see, so an empty page can name its next step. */
  routineCount: number;
}

export const TODAY_MAX_LINES = 300;
/** The furthest back a report reads; Needs you always looks this far. */
export const TODAY_MAX_WINDOW_MS = 8 * 24 * 60 * 60_000;
export const NEEDS_YOU_WINDOW_MS = 7 * 24 * 60 * 60_000;

/** A question or an approval that was answered, as a phone's "Decided" list shows it. */
export interface AnsweredAsk {
  /** The card's message id. */
  id: string;
  /** When the bot asked. */
  at: number;
  botId: string;
  threadId: string;
  kind: "question" | "approval";
  title: string;
  /** An approval: the tool's name, never what it was called with. */
  tool?: string;
  answer: "answer" | "allow" | "deny";
  /** A question: the answer's words. */
  text?: string;
  /** Who answered, when the card says so; `name` for a person signed in to the server, or a bot. */
  answeredBy?: { kind: "session" | "loopback" | "worker" | "bot"; name?: string };
}

export const ANSWERED_ASKS_DEFAULT = 20;
export const ANSWERED_ASKS_MAX = 50;
export const ANSWERED_ASKS_WINDOW_MS = 30 * 24 * 60 * 60_000;

import type { Message } from "@/state/store";
import type { SeiraColor } from "@/lib/mascot";
import { isCancelledTranscriptRow } from "../../shared/client-cancel";
import { failedTurnCause } from "../../shared/failed-turn";

export const RULER_MIN_TURNS = 4;
export const RULER_MAX_GAP = 14;
export const RULER_MIN_GAP = 5;
const SNIPPET_LIMIT = 220;

export interface RulerSpeaker {
  name: string;
  color?: SeiraColor;
}

export interface RulerTurn {
  /** The person's message that opens the turn. */
  id: string;
  prompt: string;
  hasAttachments: boolean;
  answer: string;
  speaker?: RulerSpeaker;
  at: number;
  weight: 1 | 2 | 3;
  failed: boolean;
  pinned: boolean;
}

export function plainSnippet(text: string, limit = SNIPPET_LIMIT): string {
  const plain = text
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/[*_`#>~|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= limit) return plain;
  const cut = plain.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  return `${(space > limit / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function opensTurn(message: Message): boolean {
  if (message.role !== "user" || message.queued) return false;
  return Boolean(message.text?.trim()) || Boolean(message.attachments?.length);
}

function answerWeight(length: number): RulerTurn["weight"] {
  if (length < 280) return 1;
  if (length < 1200) return 2;
  return 3;
}

/** One turn per message the person sent, holding the answers that follow it until the next one. */
export function rulerTurns(
  messages: readonly Message[],
  options: { pinnedMessageId?: string | null; speakerOf: (message: Message) => RulerSpeaker | undefined },
): RulerTurn[] {
  const turns: RulerTurn[] = [];
  let open: (RulerTurn & { answerLength: number }) | undefined;
  const close = () => {
    if (!open) return;
    const { answerLength, ...turn } = open;
    turns.push({ ...turn, weight: answerWeight(answerLength) });
    open = undefined;
  };
  for (const message of messages) {
    if (opensTurn(message)) {
      close();
      open = {
        id: message.id,
        prompt: plainSnippet(message.text ?? "", 140),
        hasAttachments: Boolean(message.attachments?.length),
        answer: "",
        at: message.at,
        weight: 1,
        failed: false,
        pinned: Boolean(options.pinnedMessageId) && message.id === options.pinnedMessageId,
        answerLength: 0,
      };
      continue;
    }
    if (!open) continue;
    if (options.pinnedMessageId && message.id === options.pinnedMessageId) open.pinned = true;
    if (message.kind === "activity" && message.tool && failedTurnCause(message.tool.name)) open.failed = true;
    if (message.role !== "bot" || message.kind !== "text" || !message.text?.trim() || isCancelledTranscriptRow(message)) continue;
    open.answerLength += message.text.length;
    if (!open.answer) {
      open.answer = plainSnippet(message.text);
      open.speaker = options.speakerOf(message);
    }
  }
  close();
  return turns;
}

export interface RulerLayout {
  /** Distance between two lines, in px. */
  gap: number;
  /** How many turns one line stands for. */
  perTick: number;
  ticks: number;
}

export function rulerLayout(turnCount: number, height: number): RulerLayout {
  if (turnCount <= 0 || height <= 0) return { gap: RULER_MAX_GAP, perTick: 1, ticks: 0 };
  const fits = Math.max(1, Math.floor(height / RULER_MIN_GAP));
  const perTick = turnCount <= fits ? 1 : Math.ceil(turnCount / fits);
  const ticks = Math.ceil(turnCount / perTick);
  const gap = Math.max(RULER_MIN_GAP, Math.min(RULER_MAX_GAP, Math.floor(height / ticks)));
  return { gap, perTick, ticks };
}

/** Extra px a line grows by while the pointer is on it or on a line next to it. */
export function lensBoost(distance: number): number {
  return [14, 8, 3][distance] ?? 0;
}

export interface RulerView {
  /** The turn being read: the last one whose start is above the reading line. */
  active: number;
  first: number;
  last: number;
}

/**
 * `tops` holds each turn's start relative to the viewport's top, or null when its row is not drawn.
 * The reading line sits a third of the way down, so a turn counts as read once its start passes it.
 */
export function rulerView(tops: readonly (number | null)[], viewportHeight: number): RulerView | null {
  const line = viewportHeight / 3;
  let active = -1;
  let first = -1;
  let last = -1;
  for (let index = 0; index < tops.length; index++) {
    const top = tops[index];
    if (top == null) continue;
    if (top <= line) active = index;
    if (top < viewportHeight) last = index;
    if (first < 0 && top >= 0 && top < viewportHeight) first = index;
  }
  if (active < 0) {
    const drawn = tops.findIndex((top) => top != null);
    if (drawn < 0) return null;
    active = drawn;
  }
  if (first < 0 || first > active) first = active;
  if (last < active) last = active;
  return { active, first, last };
}

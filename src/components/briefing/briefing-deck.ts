import type { BriefingCard } from "../../../shared/briefing";

/** The widget action of the brief card's Review button; the app opens the deck and sends nothing. */
export const BRIEF_REVIEW_ACTION = "brief.review";
export const SWIPE_FRACTION = 0.35;
export const HINT_FRACTION = 0.1;
export const MAX_TILT_DEG = 6;
export const UNDO_WINDOW_MS = 30_000;

export type DeckChoice = "skip" | "later" | "main";

/** The choice a finished drag makes: past 35% of the card's width to the right is the main action, to the left Skip. */
export function dragChoice(dx: number, width: number): "skip" | "main" | null {
  if (!(width > 0)) return null;
  if (dx > width * SWIPE_FRACTION) return "main";
  if (dx < -width * SWIPE_FRACTION) return "skip";
  return null;
}

/** The label a drag shows once it has moved far enough to mean something. */
export function dragHint(dx: number, width: number): "skip" | "main" | null {
  if (!(width > 0)) return null;
  if (dx > width * HINT_FRACTION) return "main";
  if (dx < -width * HINT_FRACTION) return "skip";
  return null;
}

/** The card leans with the drag, at most 6 degrees, a full lean at the swipe line. */
export function dragTilt(dx: number, width: number): number {
  if (!(width > 0)) return 0;
  const lean = (dx / (width * SWIPE_FRACTION)) * MAX_TILT_DEG;
  return Math.max(-MAX_TILT_DEG, Math.min(MAX_TILT_DEG, lean));
}

export function keyChoice(event: { key: string; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; isComposing?: boolean; repeat?: boolean }): DeckChoice | null {
  if (event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return null;
  if (event.key === "ArrowLeft") return "skip";
  if (event.key === "ArrowDown") return "later";
  if (event.key === "ArrowRight") return "main";
  return null;
}

export function cardsWithout(cards: readonly BriefingCard[], id: string): BriefingCard[] {
  return cards.filter((card) => card.id !== id);
}

/** Puts a card back where it was; a place past the end puts it last. */
export function cardsWith(cards: readonly BriefingCard[], card: BriefingCard, at: number): BriefingCard[] {
  if (cards.some((existing) => existing.id === card.id)) return [...cards];
  const next = [...cards];
  next.splice(Math.max(0, Math.min(at, next.length)), 0, card);
  return next;
}

export type MainPlan =
  | { kind: "accept" }
  | { kind: "thread"; botId: string; threadId: string }
  | { kind: "url"; url: string }
  | { kind: "none" };

/** What the main button does. A card that opens something only opens it; a page opens only when it is https. */
export function mainPlan(card: BriefingCard): MainPlan {
  if (card.swipe === "act") return { kind: "accept" };
  const open = card.open;
  if (open && "threadId" in open && open.botId && open.threadId) return { kind: "thread", botId: open.botId, threadId: open.threadId };
  if (open && "url" in open && /^https:\/\//i.test(open.url)) return { kind: "url", url: open.url };
  return { kind: "none" };
}

/** "2026-12-03" as the person's own calendar day, in the app's language. */
export function formatDeckDay(day: string, locale: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return "";
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(locale, { weekday: "long", month: "long", day: "numeric" }).format(date);
}

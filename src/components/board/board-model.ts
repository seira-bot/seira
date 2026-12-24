import type { BoardCard, BoardCardState, BoardColumn, BoardTodoGroup } from "../../../shared/board";
import { countsAsNeed, type NeedsYouItem } from "../../../shared/today";
import { intlLocale } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { Bot } from "@/state/store";

export const COLUMNS: ReadonlyArray<{ id: BoardColumn; label: LocaleKey }> = [
  { id: "todo", label: "board.column.todo" },
  { id: "working", label: "board.column.working" },
  { id: "needs-you", label: "board.column.needsYou" },
  { id: "done", label: "board.column.done" },
];

export const STATE_LABELS: Record<BoardCardState, LocaleKey> = {
  queued: "board.state.queued",
  running: "board.state.running",
  "waiting-teammate": "board.state.waitingTeammate",
  "needs-input": "board.state.needsInput",
  "waiting-on-you": "board.state.waitingOnYou",
  failed: "board.state.failed",
  completed: "board.state.completed",
  closed: "board.state.closed",
  open: "board.state.open",
  scheduled: "board.state.scheduled",
  unassigned: "board.state.unassigned",
};

/** The single pieces of work, each on its own, without the goals that hold them. */
export function looseCards(cards: readonly BoardCard[], botId: string | null): BoardCard[] {
  return cards.filter((card) => card.kind !== "goal" && (!botId || card.botId === botId || (card.kind === "todo" && !card.botId)));
}

/** With a bot chosen, a goal that it leads or has a part in stays whole. */
export function visibleCards(cards: readonly BoardCard[], botId: string | null): BoardCard[] {
  if (!botId) return [...cards];
  const own = new Set(looseCards(cards, botId));
  const goals = new Set(cards.filter((card) => card.kind === "goal" && card.botId === botId).map((card) => card.id));
  for (const card of own) if (card.parentCardId) goals.add(card.parentCardId);
  return cards.filter((card) => own.has(card) || goals.has(card.parentCardId ?? card.id));
}

export interface GoalParts {
  /** The cards that a column shows: each goal, and each piece of work outside a goal. */
  top: BoardCard[];
  /** The parts of a goal by the id of its card, the ones that need the person first. */
  parts: ReadonlyMap<string, BoardCard[]>;
}

const PART_ORDER: readonly BoardColumn[] = ["needs-you", "working", "todo", "done"];
const partRank = (card: BoardCard): number => (card.idle ? PART_ORDER.length : PART_ORDER.indexOf(card.column));

export function underGoals(cards: readonly BoardCard[]): GoalParts {
  const parts = new Map<string, BoardCard[]>(cards.filter((card) => card.kind === "goal").map((card) => [card.id, []]));
  const top = cards.filter((card) => {
    const goal = card.parentCardId ? parts.get(card.parentCardId) : undefined;
    goal?.push(card);
    return !goal;
  });
  for (const goal of parts.values()) goal.sort((a, b) => partRank(a) - partRank(b) || b.updatedAt - a.updatedAt);
  return { top, parts };
}

export function cardsIn(cards: readonly BoardCard[], column: BoardColumn): BoardCard[] {
  return cards.filter((card) => card.column === column);
}

/** The cards that moved to Done since midnight here. */
export function doneTodayIn(cards: readonly BoardCard[]): BoardCard[] {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  return cards.filter((card) => card.column === "done" && card.updatedAt >= day.getTime());
}

/** A conversation that nobody tracks and that is here only until the person answers. */
export const waitsUntracked = (card: BoardCard): boolean => card.untracked === true && card.column === "needs-you";

/** Whether the shown work is all finished and nothing else needs the person, whichever bot the Board shows. Not known
 * before the list of needs is read. */
export const allDone = (shown: readonly BoardCard[], all: readonly BoardCard[], needs: readonly NeedsYouItem[] | null): boolean =>
  needs !== null && shown.length > 0 && shown.every((card) => card.column === "done")
  && !all.some((card) => card.column === "needs-you") && needsYouTotal(needs, null) === 0;

/** The number on Needs you: the things that need the person, for one bot when the Board shows one. A card can stand for
 * several of them, and some have no card. */
export const needsYouTotal = (items: readonly NeedsYouItem[], botId: string | null): number =>
  items.filter((item) => countsAsNeed(item) && (!botId || ("botIds" in item ? item.botIds.includes(botId) : item.botId === botId))).length;

export const isStoppable = (card: BoardCard): boolean => card.column === "working" && !card.idle && (card.state === "running" || card.state === "waiting-teammate");

export function closerName(card: BoardCard, bots: readonly Bot[]): string | undefined {
  if (!card.closedBy) return undefined;
  const name = card.closedBy.kind === "person" ? card.closedBy.name : bots.find((bot) => bot.id === (card.closedBy as { botId: string }).botId)?.name;
  return name || undefined;
}

export const canMoveToDone = (card: BoardCard, bot: Bot | undefined): boolean => card.column === "needs-you" && bot?.yourAccess !== "view";

export const isTodoCard = (card: BoardCard): boolean => card.kind === "todo" && Boolean(card.todoId);

/** A todo that has no bot yet, whether the bot picker works on it or the person picks. */
export const isOpenTodo = (card: BoardCard): boolean => isTodoCard(card) && !card.botId && (card.state === "open" || card.state === "unassigned");

/** Only a todo that is not running and not finished can move to another bot. */
export const canDragTodo = (card: BoardCard): boolean => isTodoCard(card) && card.column !== "working" && card.column !== "done";

export const todoGroupOf = (card: BoardCard): BoardTodoGroup => card.group ?? "next";

function botRank(bots: readonly Bot[], botId: string): number {
  const at = bots.findIndex((bot) => bot.id === botId);
  return at < 0 ? bots.length : at;
}

/** Up next cards in line order: by bot as the sidebar lists them, then by place. */
export function inLineOrder(cards: readonly BoardCard[], bots: readonly Bot[]): BoardCard[] {
  return [...cards].sort((a, b) => botRank(bots, a.botId) - botRank(bots, b.botId) || (a.place ?? Infinity) - (b.place ?? Infinity));
}

export function todoGroups(cards: readonly BoardCard[], bots: readonly Bot[]): Array<{ id: BoardTodoGroup; cards: BoardCard[] }> {
  const pick = (id: BoardTodoGroup) => cards.filter((card) => todoGroupOf(card) === id);
  return [
    { id: "open" as const, cards: pick("open") },
    { id: "next" as const, cards: inLineOrder(pick("next"), bots) },
    { id: "scheduled" as const, cards: pick("scheduled") },
  ].filter((group) => group.cards.length > 0);
}

/** 1st, 2nd, 3rd in English; the plain number in other languages. */
export function ordinal(place: number): string {
  const locale = intlLocale();
  if (!locale.toLowerCase().startsWith("en")) return String(place);
  const rule = new Intl.PluralRules(locale, { type: "ordinal" }).select(place);
  return `${place}${rule === "one" ? "st" : rule === "two" ? "nd" : rule === "few" ? "rd" : "th"}`;
}

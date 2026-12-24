import type { BoardCard } from "../../../shared/board";
import { t } from "@/lib/i18n";
import type { TodoLine } from "./todo-line";

const titleOf = (card: BoardCard): string => card.title || t("task.untitledConversation");

/** A hand-off that waits for one that was not done: only the person starts or closes it. */
export const isBlockedPart = (card: BoardCard): boolean => card.kind === "handoff" && card.state === "needs-input" && card.waitsFor !== undefined;

const earlierOf = (card: BoardCard, cards: readonly BoardCard[]): BoardCard[] =>
  (card.waitsFor ?? []).flatMap((id) => cards.find((one) => one.id === id) ?? []).filter((one) => one.state !== "completed");

/** The titles of the work that a hand-off still waits for. */
export const waitsForTitles = (card: BoardCard, cards: readonly BoardCard[]): string[] =>
  card.kind === "handoff" && card.state === "queued" ? earlierOf(card, cards).map(titleOf) : [];

/** The titles of the work that was not done. Empty when it is not on the Board, for example because it was stopped; the
 * question of the card then names it. */
export const notDoneTitles = (card: BoardCard, cards: readonly BoardCard[]): string[] =>
  isBlockedPart(card) ? earlierOf(card, cards).filter((one) => one.state === "failed" || one.state === "closed").map(titleOf) : [];

const firstAndMore = (titles: readonly string[], one: "board.waits.for" | "board.waits.notDone", more: "board.waits.forMore" | "board.waits.notDoneMore"): string =>
  titles.length > 1 ? t(more, { title: titles[0]!, count: titles.length - 1 }) : t(one, { title: titles[0]! });

/** What a hand-off that has not started waits for, in place of its state; null when it waits for nothing. */
export function waitLine(card: BoardCard, cards: readonly BoardCard[]): TodoLine | null {
  if (isBlockedPart(card)) return { text: t("board.waits.notStarted"), tone: "alert" };
  const titles = waitsForTitles(card, cards);
  return titles.length > 0 ? { text: firstAndMore(titles, "board.waits.for", "board.waits.forMore"), tone: "plain" } : null;
}

/** Why a hand-off did not start by itself: the work that was not done, else the question of the card. */
export function notDoneLine(card: BoardCard, cards: readonly BoardCard[]): string | undefined {
  const titles = notDoneTitles(card, cards);
  return titles.length > 0 ? firstAndMore(titles, "board.waits.notDone", "board.waits.notDoneMore") : card.question;
}

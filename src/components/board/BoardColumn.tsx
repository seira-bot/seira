import type { ReactNode } from "react";

import type { BoardCard, BoardTodoGroup } from "../../../shared/board";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { Bot } from "@/state/store";
import { todoGroups } from "./board-model";

const GROUP_LABELS: Record<BoardTodoGroup, LocaleKey> = {
  open: "board.group.open",
  next: "board.group.next",
  scheduled: "board.group.scheduled",
};

/** The cards of To do, under Open, Up next and Scheduled. */
export function TodoCards({ cards, bots, rowOf }: { cards: readonly BoardCard[]; bots: readonly Bot[]; rowOf: (card: BoardCard) => ReactNode }) {
  return todoGroups(cards, bots).map((group) => (
    <section key={group.id} data-board-group={group.id} aria-labelledby={`board-group-${group.id}`} className="flex flex-col gap-2">
      <h3 id={`board-group-${group.id}`} className="px-1 pt-1 text-[12px] font-medium text-ink-tertiary">{t(GROUP_LABELS[group.id])}</h3>
      <ul className="flex flex-col gap-2">{group.cards.map(rowOf)}</ul>
    </section>
  ));
}

export function BoardColumn({ id, label, cards, bots, rowOf, top, note }: {
  id: string;
  label: LocaleKey;
  cards: readonly BoardCard[];
  bots: readonly Bot[];
  rowOf: (card: BoardCard) => ReactNode;
  /** Sits above the cards: the new todo form in To do. */
  top?: ReactNode;
  /** Stands in the place of the cards when the column has none. */
  note?: ReactNode;
}) {
  return (
    <section id={`board-column-${id}`} data-board-column={id} aria-labelledby={`board-heading-${id}`} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <h2 id={`board-heading-${id}`} className="px-1 pb-2 text-[13px] font-semibold text-ink">{t(label)}</h2>
      {top}
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pb-2">
        {id === "todo"
          ? <TodoCards cards={cards} bots={bots} rowOf={rowOf} />
          : cards.length === 0 && note ? note : <ul className="flex flex-col gap-2">{cards.map(rowOf)}</ul>}
      </div>
    </section>
  );
}

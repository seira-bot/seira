import type { ReactNode, RefObject } from "react";

import type { BoardCard } from "../../../shared/board";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { TodoCards } from "./BoardColumn";
import { listGroups } from "./board-model";
import { useKeptScroll } from "./use-kept-scroll";

/** The Board in a narrow window: the cards of every column in one list, without the groups that have none. */
export function BoardList({ cards, bots, rowOf, scroll, adding, todoTop, note }: {
  cards: readonly BoardCard[];
  bots: readonly Bot[];
  rowOf: (card: BoardCard) => ReactNode;
  scroll: RefObject<number>;
  /** The new todo form is open: To do shows also when it has no card. */
  adding: boolean;
  /** Sits above the cards of To do. */
  todoTop: ReactNode;
  note: ReactNode;
}) {
  const groups = listGroups(cards).filter((group) => group.cards.length > 0 || (group.id === "todo" && adding));
  return (
    <div {...useKeptScroll(scroll)} data-board-list="" className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 pb-4 sm:px-6">
      {note}
      {groups.map((group) => (
        <section key={group.id} data-board-list-group={group.id} aria-labelledby={`board-heading-${group.id}`}>
          <h2 id={`board-heading-${group.id}`} className="px-1 pb-2 text-[13px] font-semibold text-ink">{t(group.label)}</h2>
          {group.id === "todo"
            ? <>{todoTop}<div className="flex flex-col gap-2"><TodoCards cards={group.cards} bots={bots} rowOf={rowOf} /></div></>
            : <ul className="flex flex-col gap-2">{group.cards.map(rowOf)}</ul>}
        </section>
      ))}
    </div>
  );
}

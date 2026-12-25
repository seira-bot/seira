import { ArrowLeft, ChevronRight } from "lucide-react";
import type { Ref, RefObject } from "react";

import type { BoardCard } from "../../../shared/board";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { cardEdge } from "./BoardCardButton";
import { GoalSummary, PartRow } from "./GoalCard";
import { useKeptScroll } from "./use-kept-scroll";

/** A goal in the narrow list: its header only, which opens the goal's screen. */
export function GoalLink({ card, parts, onOpen }: { card: BoardCard; parts: readonly BoardCard[]; onOpen: () => void }) {
  return (
    <li data-board-goal={card.id}>
      <button type="button" data-board-goal-open="" onClick={onOpen}
        className={cn("flex w-full items-center gap-2 rounded-xl bg-card p-3 text-start transition-colors duration-150 hover:bg-raised-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus motion-reduce:transition-none", cardEdge(card))}>
        <span className="flex min-w-0 flex-1 flex-col gap-1.5">
          <span dir="auto" className="line-clamp-2 break-words text-[13px] font-medium text-ink">{card.title || t("task.untitledConversation")}</span>
          <GoalSummary card={card} parts={parts} />
        </span>
        <ChevronRight size={16} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-ink-tertiary rtl:-scale-x-100" />
      </button>
    </li>
  );
}

/** One goal on the whole of a narrow Board, with every part as a row. */
export function GoalScreen({ card, parts, cards, bots, scroll, backRef, onBack, onOpen }: {
  card: BoardCard;
  parts: readonly BoardCard[];
  /** Every card of the Board, to name the work that a part waits for. */
  cards: readonly BoardCard[];
  bots: readonly Bot[];
  scroll: RefObject<number>;
  backRef: Ref<HTMLButtonElement>;
  onBack: () => void;
  onOpen: (part: BoardCard) => void;
}) {
  return (
    <section data-board-goal={card.id} data-board-goal-screen="" aria-labelledby="board-goal-title" className="flex min-h-0 flex-1 flex-col px-4 sm:px-6">
      <button ref={backRef} type="button" data-board-goal-back="" onClick={onBack}
        className="-ms-1.5 flex h-9 touch:h-10 shrink-0 items-center gap-1.5 self-start rounded-lg px-1.5 text-[13px] font-medium text-ink-secondary hover:bg-ink/[0.05] hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
        <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" className="rtl:-scale-x-100" />{t("board.goal.back")}
      </button>
      <div {...useKeptScroll(scroll)} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pb-4 pt-1">
        <div className="flex flex-col gap-1 px-1">
          <h2 id="board-goal-title" dir="auto" className="break-words text-[15px] font-semibold text-ink">{card.title || t("task.untitledConversation")}</h2>
          <GoalSummary card={card} parts={parts} />
        </div>
        <ul aria-labelledby="board-goal-title" className={cn("flex flex-col gap-1 rounded-xl bg-card p-1.5", cardEdge(card))}>
          {parts.map((part) => <PartRow key={part.id} part={part} cards={cards} bots={bots} selected={false} onOpen={() => onOpen(part)} />)}
        </ul>
      </div>
    </section>
  );
}

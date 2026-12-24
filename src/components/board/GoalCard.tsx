import { useId } from "react";

import type { BoardCard } from "../../../shared/board";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { BotAvatar } from "../Avatar";
import { closerName } from "./board-model";
import { cardEdge, stateLine } from "./BoardCardButton";
import { isBlockedPart, notDoneLine, waitLine } from "./wait-line";

const SHOWN_PARTS = 4;

const dotOf = (part: BoardCard): string => {
  if (part.state === "failed") return "bg-danger";
  if (part.column === "needs-you") return "bg-accent";
  if (part.column === "done") return "bg-success";
  return part.column === "working" && !part.idle ? "bg-ink-secondary" : "border border-ink-tertiary";
};

export function PartRow({ part, cards, bots, selected, onOpen }: { part: BoardCard; cards: readonly BoardCard[]; bots: readonly Bot[]; selected: boolean; onOpen: () => void }) {
  const bot = bots.find((one) => one.id === part.botId);
  const state = waitLine(part, cards)?.text ?? (part.state === "queued" ? t("board.group.next") : stateLine(part, bot, closerName(part, bots)));
  const words = (isBlockedPart(part) ? notDoneLine(part) : part.question) ?? part.error ?? part.statusLine ?? (part.title || t("task.untitledConversation"));
  return (
    <li>
      <button type="button" data-board-card={part.id} aria-current={selected || undefined} onClick={onOpen}
        className="flex w-full touch:min-h-10 items-start gap-2 rounded-lg px-1.5 py-1 text-start transition-colors duration-150 hover:bg-raised-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus aria-[current=true]:bg-raised motion-reduce:transition-none">
        <span aria-hidden="true" data-board-part-dot={part.column} className={cn("mt-[5px] size-2 shrink-0 rounded-full", dotOf(part))} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-[12px]">
            {bot && <BotAvatar bot={bot} size={14} label="" />}
            {bot && <span className="min-w-0 truncate font-medium text-ink">{bot.name}</span>}
            <span dir="auto" className={cn("min-w-0 truncate", part.column === "needs-you" ? "font-medium text-accent-text" : "text-ink-tertiary")}>{state}</span>
          </span>
          <span dir="auto" className="line-clamp-2 break-words text-[12px] text-ink-secondary">{words}</span>
        </span>
      </button>
    </li>
  );
}

/** "2 of 3 done · 1 needs you" */
export function GoalSummary({ card, parts }: { card: BoardCard; parts: readonly BoardCard[] }) {
  const asking = parts.filter((part) => part.column === "needs-you").length;
  const { done, total } = card.children ?? { done: parts.filter((part) => part.column === "done").length, total: parts.length };
  const summary = [
    t("board.goal.done", { done, total }),
    ...(asking > 0 ? [t(asking === 1 ? "board.goal.needsYou.one" : "board.goal.needsYou.other", { count: asking })] : []),
    ...(card.column === "working" && done === total ? [t("board.state.running")] : []),
  ].join(" · ");
  return <span data-board-goal-summary="" className={cn("block text-[12px]", asking > 0 ? "font-medium text-accent-text" : "text-ink-tertiary")}>{summary}</span>;
}

/** One goal with its parts as rows. Each row opens the panel of its part; the goal itself has no action. */
export function GoalCard({ card, parts, cards, bots, openId, unfolded, onOpen, onToggle }: {
  card: BoardCard;
  parts: readonly BoardCard[];
  /** Every card of the Board, to name the work that a part waits for. */
  cards: readonly BoardCard[];
  bots: readonly Bot[];
  openId: string | null;
  unfolded: boolean;
  onOpen: (part: BoardCard) => void;
  onToggle: () => void;
}) {
  const title = useId();
  const list = useId();
  const short = parts.filter((part, at) => at < SHOWN_PARTS || part.id === openId);
  const hidden = parts.length - short.length;
  return (
    <li data-board-goal={card.id} className={cn("flex flex-col gap-1.5 rounded-xl bg-card p-1.5", cardEdge(card))}>
      <div className="flex flex-col gap-0.5 px-1.5 pt-1.5">
        <h3 id={title} dir="auto" className="line-clamp-2 break-words text-[13px] font-medium text-ink">{card.title || t("task.untitledConversation")}</h3>
        <GoalSummary card={card} parts={parts} />
      </div>
      <ul id={list} aria-labelledby={title} className="flex flex-col">
        {(unfolded ? parts : short).map((part) => (
          <PartRow key={part.id} part={part} cards={cards} bots={bots} selected={part.id === openId} onOpen={() => onOpen(part)} />
        ))}
      </ul>
      {hidden > 0 && (
        <button type="button" data-board-goal-fold="" aria-expanded={unfolded} aria-controls={list} onClick={onToggle}
          className="min-h-7 touch:min-h-10 self-start rounded-lg px-1.5 py-1 text-[12px] font-medium text-ink-secondary hover:bg-raised-hover hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
          {unfolded ? t("board.goal.less") : t("board.goal.more", { count: hidden })}
        </button>
      )}
    </li>
  );
}

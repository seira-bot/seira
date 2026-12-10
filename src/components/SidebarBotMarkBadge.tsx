import type { Dispatch, KeyboardEvent, MouseEvent } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Action, Bot } from "@/state/store";
import { teamChats } from "@/state/team-chats";
import { botMarks, openBotThread, shownBotThread } from "@/state/thread-navigation";

import { RowDot } from "./SidebarRowMarkers";

type MarkBot = Pick<Bot, "id" | "threadId" | "switchingTo" | "mainThreadId" | "tasks">;

export function marksFor(bot: MarkBot, onScreen: boolean) {
  return teamChats() ? { count: 0, thread: null, waiting: false } : botMarks(bot, shownBotThread(bot, onScreen));
}

/** A bot's own badge: how many of its threads need a look. A click opens the one that matters most. */
export function BotMarkBadge({ bot, onScreen, showThreads, dispatch, className }: { bot: MarkBot; onScreen: boolean; showThreads: boolean; dispatch: Dispatch<Action>; className?: string }) {
  const { count, thread, waiting } = marksFor(bot, onScreen);
  if (!thread) return null;
  const label = t(count === 1 ? "sidebar.bot.marksOne" : "sidebar.bot.marks", { count });
  const open = (event: MouseEvent) => {
    event.stopPropagation();
    openBotThread(dispatch, bot, thread, showThreads);
  };
  return (
    <button type="button" data-bot-mark-badge={bot.id} data-mark-waiting={waiting || undefined} aria-label={label} title={label}
      onClick={open} onKeyDown={(event: KeyboardEvent) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}
      className={cn("flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none tabular-nums touch:h-6 touch:min-w-6", waiting ? "bg-warning text-panel" : "bg-accent text-white", className)}>
      {count}
    </button>
  );
}

/** The mark at the end of a bot row: the badge when threads need a look, else the plain dot a quiet row still shows. */
export function BotRowMark({ bot, onScreen, showThreads, dispatch, dot, waiting }: { bot: MarkBot; onScreen: boolean; showThreads: boolean; dispatch: Dispatch<Action>; dot: boolean; waiting: boolean }) {
  if (marksFor(bot, onScreen).thread) return <BotMarkBadge bot={bot} onScreen={onScreen} showThreads={showThreads} dispatch={dispatch} className="relative z-10" />;
  return dot ? <RowDot waiting={waiting} /> : null;
}

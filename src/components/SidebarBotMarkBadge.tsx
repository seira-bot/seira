import { useLayoutEffect, useRef, type Dispatch, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Action, Bot } from "@/state/store";
import { teamChats } from "@/state/team-chats";
import { botMarks, openBotThread, shownBotThread } from "@/state/thread-navigation";

import { RowDot } from "./SidebarRowMarkers";

const BADGE_SIZE = "flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none tabular-nums touch:h-6 touch:min-w-6";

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
      className={cn(BADGE_SIZE, waiting ? "bg-warning text-panel" : "bg-accent text-white", className)}>
      {count}
    </button>
  );
}

/** The mark at the end of a bot row. The badge is a button, so it sits beside the row's own button, not inside it: the
 * row keeps an invisible copy in the line to hold the space, and the badge is laid over that spot. */
export function useRowMark({ bot, onScreen, showThreads, dispatch, dot, waiting, enabled }: { bot: MarkBot; onScreen: boolean; showThreads: boolean; dispatch: Dispatch<Action>; dot: boolean; waiting: boolean; enabled: boolean }): { slot: ReactNode; badge: ReactNode } {
  const marks = marksFor(bot, onScreen);
  const marked = enabled && marks.thread !== null;
  const slot = useRef<HTMLSpanElement>(null);
  const host = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const spot = slot.current, badge = host.current, row = badge?.parentElement;
    if (!spot || !badge || !row) return;
    const place = () => {
      const at = spot.getBoundingClientRect(), box = row.getBoundingClientRect();
      badge.style.left = `${at.left - box.left}px`;
      badge.style.top = `${at.top - box.top}px`;
    };
    place();
    const events = ["pointerenter", "pointerleave", "focusin", "focusout"] as const;
    for (const name of events) row.addEventListener(name, place);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(row);
    return () => { for (const name of events) row.removeEventListener(name, place); observer?.disconnect(); };
  });
  if (!enabled) return { slot: null, badge: null };
  if (!marked) return { slot: dot ? <RowDot waiting={waiting} /> : null, badge: null };
  return {
    slot: <span ref={slot} aria-hidden="true" className={cn(BADGE_SIZE, "invisible")}>{marks.count}</span>,
    badge: <span ref={host} className="absolute z-10"><BotMarkBadge bot={bot} onScreen={onScreen} showThreads={showThreads} dispatch={dispatch} /></span>,
  };
}

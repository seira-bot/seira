import { useLayoutEffect, useRef, type Dispatch, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { panelStatusCounts, type PanelStatusCounts } from "@/lib/panel-threads";
import type { LocaleKey } from "@/locales";
import { useStoreSelector } from "@/state/store-select";
import type { Action, Bot, Group } from "@/state/store";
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

type RowMarkProps = { bot: MarkBot; onScreen: boolean; showThreads: boolean; dispatch: Dispatch<Action> };

/** The badge of a row is a button, so it sits beside the row's own button, not inside it: the line keeps an invisible
 * copy to hold the space, and the badge is laid over that spot. */
function RowMarkBadge(props: RowMarkProps) {
  const host = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const badge = host.current, row = badge?.parentElement;
    const spot = row?.querySelector<HTMLElement>("[data-bot-mark-slot]");
    if (!badge || !row || !spot) return;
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
  return <span ref={host} className="absolute z-10"><BotMarkBadge {...props} /></span>;
}

/** What a bot row shows at the end of its line (`slot`) and beside its button (`badge`). */
export function rowMark({ dot, waiting, enabled, ...props }: RowMarkProps & { dot: boolean; waiting: boolean; enabled: boolean }): { slot: ReactNode; badge: ReactNode } {
  if (!enabled) return { slot: null, badge: null };
  const marks = marksFor(props.bot, props.onScreen);
  if (!marks.thread) return { slot: dot ? <RowDot waiting={waiting} /> : null, badge: null };
  return {
    slot: <span data-bot-mark-slot="" aria-hidden="true" className={cn(BADGE_SIZE, "invisible")}>{marks.count}</span>,
    badge: <RowMarkBadge {...props} />,
  };
}

const PANEL_BADGES: ReadonlyArray<{ status: keyof PanelStatusCounts; label: LocaleKey; tone: string }> = [
  { status: "waiting", label: "panel.badge.waiting", tone: "bg-warning text-panel" },
  { status: "running", label: "panel.badge.running", tone: "bg-success text-panel" },
  { status: "failed", label: "panel.badge.failed", tone: "bg-danger text-panel" },
];

/** Status badges of a bot or room row in Panel mode: how many of its threads run, wait on you or failed. They give way to the row's actions on hover. */
export function PanelRowStatus({ owner }: { owner: Bot | Group }) {
  const bots = useStoreSelector((state) => state.bots);
  const counts = panelStatusCounts(owner, bots);
  const shown = PANEL_BADGES.filter((badge) => counts[badge.status] > 0);
  if (shown.length === 0) return null;
  return (
    <span data-panel-row-status={owner.id} className="ml-auto flex shrink-0 items-center gap-1 transition-opacity group-hover:opacity-0 group-focus-within:opacity-0 touch:opacity-0">
      {shown.map((badge) => {
        const label = t(badge.label, { count: counts[badge.status] });
        return (
          <span key={badge.status} role="img" aria-label={label} title={label} data-panel-badge={badge.status}
            className={cn(BADGE_SIZE, badge.tone)}>
            <span aria-hidden="true">{counts[badge.status]}</span>
          </span>
        );
      })}
    </span>
  );
}

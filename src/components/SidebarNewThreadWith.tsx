import { ChevronRight, MessageSquarePlus } from "lucide-react";
import { useState, type Dispatch } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Action, Bot } from "@/state/store";

type ChatBot = Pick<Bot, "id" | "name" | "hidden" | "movedTo" | "yourAccess">;

/** The bots the person can start a thread with: not archived, not moved away, not view-only. */
export function threadBots<B extends ChatBot>(bots: readonly B[]): B[] {
  return bots.filter((bot) => !bot.hidden && !bot.movedTo && bot.yourAccess !== "view");
}

/** The + menu's "New thread with…": the bots to choose from, and a new thread with the one chosen. */
export function NewThreadWithItem({ bots, dispatch, itemClass, onClose }: { bots: readonly ChatBot[]; dispatch: Dispatch<Action>; itemClass: string; onClose: () => void }) {
  const [open, setOpen] = useState(false);
  const choices = threadBots(bots);
  if (choices.length === 0) return null;
  return (
    <>
      <button type="button" role="menuitem" data-new-thread-with="" aria-haspopup="menu" aria-expanded={open} className={itemClass} onClick={() => setOpen((value) => !value)}>
        <MessageSquarePlus size={16} className="shrink-0 text-ink-secondary" />
        <span className="min-w-0 flex-1 truncate">{t("sidebar.newThreadWith")}</span>
        <ChevronRight size={14} aria-hidden="true" className={cn("shrink-0 text-ink-secondary transition-transform rtl:-scale-x-100", open && "rotate-90 rtl:-scale-x-100")} />
      </button>
      {open && (
        <div role="group" aria-label={t("sidebar.newThreadWith")} className="flex max-h-[min(40vh,280px)] flex-col overflow-y-auto">
          {choices.map((bot) => (
            <button key={bot.id} type="button" role="menuitem" data-new-thread-bot={bot.id} className={cn(itemClass, "pl-8")}
              onClick={() => { onClose(); dispatch({ type: "newTask", botId: bot.id }); }}>
              <span className="min-w-0 truncate" title={bot.name}>{bot.name}</span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}

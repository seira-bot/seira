import { Users } from "lucide-react";
import { t } from "@/lib/i18n";
import { localizedTaskTitle } from "@/lib/task-title";
import type { Bot } from "@/state/store";
import { BotAvatar } from "../Avatar";
import { attentionOwnerName, type AttentionThread } from "../SidebarBotActivity";
import { threadRecency, threadUpdatedLabel } from "../SidebarThreadRow";

/** A conversation with an unread reply, under For your info. It leaves the list once the person reads the conversation. */
export function InboxThreadRow({ thread, bot, now, onOpen }: { thread: AttentionThread; bot?: Bot; now: number; onOpen(thread: AttentionThread): void }) {
  const name = attentionOwnerName(thread);
  const title = localizedTaskTitle(thread.task.title);
  const at = threadRecency(thread.task);
  return (
    <button type="button" data-inbox-thread={thread.task.threadId} data-tab="info" data-unread="" title={`${name} · ${title}`} onClick={() => onOpen(thread)}
      className="flex w-full min-w-0 items-start gap-3 rounded-xl p-3 text-start text-[13px] text-ink ring-1 ring-inset ring-ink/[0.07] outline-none hover:bg-raised/70 focus-visible:ring-2 focus-visible:ring-accent/60">
      <span data-inbox-unread-dot="" aria-hidden="true" className="mt-[7px] size-1.5 shrink-0 rounded-full bg-accent" />
      <span className="flex size-6 shrink-0 items-center justify-center" aria-hidden="true">
        {bot ? <BotAvatar bot={bot} state="happy" size={24} animated={false} /> : <Users size={16} className="text-ink-secondary" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-1.5">
          <span className="min-w-0 flex-1 truncate font-semibold">{name}</span>
          {at > 0 && <span className="shrink-0 ps-1 text-[11px] tabular-nums text-ink-tertiary">{threadUpdatedLabel(at, now)}</span>}
        </span>
        <span className="flex items-baseline gap-1.5 text-[12px]">
          <span className="min-w-0 flex-1 truncate text-ink-secondary">{title}</span>
          <span className="shrink-0 text-[11px] font-medium text-accent">{t("task.unread")}</span>
        </span>
      </span>
    </button>
  );
}

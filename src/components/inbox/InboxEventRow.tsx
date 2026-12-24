import { memo } from "react";
import { AlertTriangle, AtSign, CheckCircle2, CircleHelp, HandHelping, Info, KeyRound, LogIn, MessagesSquare, Newspaper, RotateCcw, Wallet, type LucideIcon } from "lucide-react";
import type { NotificationLogEntry, NotifyKind } from "../../../shared/notification";
import { plainPreviewText } from "../../../shared/plain-preview";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { AppState, Bot } from "@/state/store";
import type { LocaleKey } from "@/locales";
import { BotAvatar } from "../Avatar";
import { threadUpdatedLabel } from "../SidebarThreadRow";

const KIND_LOOK: Record<NotifyKind, { Icon: LucideIcon; className: string; status: LocaleKey }> = {
  done: { Icon: CheckCircle2, className: "text-success", status: "notifications.status.done" },
  "delegation-settled": { Icon: CheckCircle2, className: "text-success", status: "notifications.status.done" },
  approval: { Icon: HandHelping, className: "text-warning", status: "notifications.status.approval" },
  question: { Icon: CircleHelp, className: "text-warning", status: "notifications.status.question" },
  "sign-in": { Icon: LogIn, className: "text-warning", status: "notifications.status.signIn" },
  secret: { Icon: KeyRound, className: "text-warning", status: "notifications.status.secret" },
  mention: { Icon: AtSign, className: "text-accent", status: "notifications.status.mention" },
  "thread-reply": { Icon: MessagesSquare, className: "text-accent", status: "notifications.status.threadReply" },
  incident: { Icon: AlertTriangle, className: "text-danger", status: "notifications.status.problem" },
  "turn-failed": { Icon: AlertTriangle, className: "text-danger", status: "notifications.status.failed" },
  "routine-failed": { Icon: AlertTriangle, className: "text-danger", status: "notifications.status.failed" },
  "routine-deferred": { Icon: RotateCcw, className: "text-accent", status: "notifications.status.deferred" },
  spend: { Icon: Wallet, className: "text-accent", status: "notifications.status.spend" },
  brief: { Icon: Newspaper, className: "text-accent", status: "notifications.status.brief" },
  wait: { Icon: CheckCircle2, className: "text-success", status: "notifications.status.done" },
  notice: { Icon: Info, className: "text-accent", status: "notifications.status.notice" },
};

/** The conversations events can be about, by id, with their names now; one that is missing is unknown or deleted. */
export function threadNames(bots: AppState["bots"], groups: AppState["groups"]): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const bot of bots) for (const task of bot.tasks ?? []) if (task.title) names.set(task.threadId, task.title);
  for (const group of groups) {
    names.set(group.threadId, group.name);
    for (const task of group.tasks ?? []) names.set(task.threadId, task.title || group.name);
  }
  return names;
}

export const InboxEventRow = memo(function InboxEventRow({ entry, bot, thread, now, onOpen }: {
  entry: NotificationLogEntry; bot?: Bot; thread?: string; now: number; onOpen(entry: NotificationLogEntry): void;
}) {
  const { Icon, className, status } = KIND_LOOK[entry.kind] ?? KIND_LOOK.done;
  return (
    <button type="button" data-inbox-event={entry.id} data-tab="info" data-unread={entry.read ? undefined : ""} title={entry.title} onClick={() => onOpen(entry)}
      className={cn("flex w-full min-w-0 items-start gap-3 rounded-xl p-3 text-start text-[13px] ring-1 ring-inset ring-ink/[0.07] outline-none hover:bg-raised/70 focus-visible:ring-2 focus-visible:ring-accent/60",
        entry.read ? "text-ink-secondary" : "text-ink")}>
      {!entry.read && <span data-inbox-unread-dot="" aria-hidden="true" className="mt-[7px] size-1.5 shrink-0 rounded-full bg-accent" />}
      <span className="flex size-6 shrink-0 items-center justify-center" aria-hidden="true">
        {bot && !entry.fromPerson ? <BotAvatar bot={bot} state="happy" size={24} animated={false} /> : <Icon size={16} className={className} />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-1.5">
          <span className={cn("min-w-0 truncate", entry.read ? "font-medium" : "font-semibold")}>{thread ? entry.fromPerson ?? entry.botName : entry.title}</span>
          {thread && <span className="min-w-0 flex-1 truncate text-[12px] text-ink-tertiary">{t("inbox.in", { title: thread })}</span>}
          <span className="ms-auto shrink-0 ps-1 text-[11px] tabular-nums text-ink-tertiary">{threadUpdatedLabel(entry.at, now)}</span>
        </span>
        <span className="flex items-baseline gap-1.5 text-[12px]">
          <span className="min-w-0 flex-1 truncate text-ink-secondary">{plainPreviewText(entry.body)}</span>
          <span className={cn("shrink-0 text-[11px] font-medium", className)}>{t(status)}</span>
        </span>
      </span>
    </button>
  );
});

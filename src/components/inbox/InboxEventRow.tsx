import { AlertTriangle, AtSign, CheckCircle2, CircleHelp, HandHelping, Info, KeyRound, LogIn, Newspaper, RotateCcw, Wallet, type LucideIcon } from "lucide-react";
import type { NotificationLogEntry, NotifyKind } from "../../../shared/notification";
import { plainPreviewText } from "../../../shared/plain-preview";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useStore, type AppState } from "@/state/store";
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
  incident: { Icon: AlertTriangle, className: "text-danger", status: "notifications.status.problem" },
  "turn-failed": { Icon: AlertTriangle, className: "text-danger", status: "notifications.status.failed" },
  "routine-failed": { Icon: AlertTriangle, className: "text-danger", status: "notifications.status.failed" },
  "routine-deferred": { Icon: RotateCcw, className: "text-accent", status: "notifications.status.deferred" },
  spend: { Icon: Wallet, className: "text-accent", status: "notifications.status.spend" },
  brief: { Icon: Newspaper, className: "text-accent", status: "notifications.status.brief" },
  wait: { Icon: CheckCircle2, className: "text-success", status: "notifications.status.done" },
  notice: { Icon: Info, className: "text-accent", status: "notifications.status.notice" },
};

/** The conversation an event is about, by its name now; null for one that is unknown or deleted. */
export function eventThreadName(threadId: string, state: Pick<AppState, "bots" | "groups">): string | null {
  const group = state.groups.find((one) => one.threadId === threadId || one.tasks?.some((task) => task.threadId === threadId));
  const tasks = group ? group.tasks : state.bots.find((bot) => bot.tasks?.some((task) => task.threadId === threadId))?.tasks;
  return tasks?.find((task) => task.threadId === threadId)?.title || group?.name || null;
}

export function InboxEventRow({ entry, now, onOpen }: { entry: NotificationLogEntry; now: number; onOpen(entry: NotificationLogEntry): void }) {
  const { state } = useStore();
  const { Icon, className, status } = KIND_LOOK[entry.kind] ?? KIND_LOOK.done;
  const bot = state.bots.find((one) => one.id === entry.botId);
  const thread = eventThreadName(entry.threadId, state);
  return (
    <button type="button" data-inbox-event={entry.id} data-tab="info" data-unread={entry.read ? undefined : ""} title={entry.title} onClick={() => onOpen(entry)}
      className={cn("flex w-full min-w-0 items-start gap-3 rounded-xl p-3 text-start text-[13px] ring-1 ring-inset ring-ink/[0.07] outline-none hover:bg-raised/70 focus-visible:ring-2 focus-visible:ring-accent/60",
        entry.read ? "text-ink-secondary" : "text-ink")}>
      {!entry.read && <span data-inbox-unread-dot="" aria-hidden="true" className="mt-[7px] size-1.5 shrink-0 rounded-full bg-accent" />}
      <span className="flex size-6 shrink-0 items-center justify-center" aria-hidden="true">
        {bot ? <BotAvatar bot={bot} state="happy" size={24} animated={false} /> : <Icon size={16} className={className} />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-1.5">
          <span className={cn("min-w-0 truncate", entry.read ? "font-medium" : "font-semibold")}>{thread ? entry.botName : entry.title}</span>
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
}

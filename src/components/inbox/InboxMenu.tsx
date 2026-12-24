import { Check, MoreHorizontal } from "lucide-react";
import type { InboxView } from "../../../shared/inbox";
import { t } from "@/lib/i18n";
import { requestInboxSummary, setInboxSummarizer } from "@/state/inbox";
import { setInboxEveryEvent, useInboxEveryEvent } from "@/lib/notification-preferences";
import { useStore } from "@/state/store";
import { usePanelSidebar } from "@/lib/panel-sidebar";
import { SidebarPopoverMenu, type SidebarMenuItem } from "../SidebarPopoverMenu";
import { roundButtonCls } from "../bot-panel/rows";
import { setAttentionPinned, useAttentionPinned } from "./attention-pinned";
import { isNews } from "./inbox-kind";

const mark = (on: boolean) => ({ checked: on, trailing: on ? <Check size={14} aria-hidden="true" className="shrink-0" /> : null });

/** The Inbox's options: list every event, keep Active Threads in a sidebar that has it, and where a summary is written, write it now, pick who writes it or turn it off. */
export function InboxMenu({ view }: { view: InboxView }) {
  const { state } = useStore();
  const everyEvent = useInboxEveryEvent();
  const activeThreads = useAttentionPinned();
  const panel = usePanelSidebar(true);
  const writer = view.summarizer;
  const few = view.rows.filter(isNews).length < 2;
  const summary: SidebarMenuItem[] = !writer ? [] : [
    { key: "summarize", separatorBefore: true, label: t("inbox.menu.summarizeNow"), disabled: few, ...(few ? { subtitle: t("inbox.menu.summarizeNeedsMore") } : {}), onSelect: () => void requestInboxSummary(true) },
    ...state.bots.filter((bot) => !bot.hidden).map((bot, index): SidebarMenuItem => ({
      key: `writer-${bot.id}`, label: bot.name, ...mark(writer.botId === bot.id), ...(index === 0 ? { heading: t("inbox.menu.writer"), separatorBefore: true } : {}), onSelect: () => void setInboxSummarizer(bot.id),
    })),
    { key: "writer-off", label: t("inbox.menu.off"), ...mark(writer.botId === null), onSelect: () => void setInboxSummarizer(null) },
  ];
  const items: SidebarMenuItem[] = [
    { key: "every-event", label: t("inbox.everyEvent"), subtitle: t("notifications.retention"), ...mark(everyEvent), multiple: true, onSelect: () => setInboxEveryEvent(!everyEvent) },
    ...(panel ? [] : [{ key: "active-threads", label: t("inbox.menu.activeThreads"), ...mark(activeThreads), multiple: true, onSelect: () => setAttentionPinned(!activeThreads) }]),
    ...summary,
  ];
  return (
    <SidebarPopoverMenu items={items} ariaLabel={t("inbox.menu.label")} placement="below" align="end" triggerClassName="shrink-0 rounded-full" triggerTitle={t("inbox.menu.label")}
      renderTrigger={() => <span data-inbox-menu className={roundButtonCls}><MoreHorizontal size={16} aria-hidden="true" /></span>} />
  );
}

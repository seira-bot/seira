import { PanelLeftClose } from "lucide-react";
import { useId } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { closePanelActivity } from "@/lib/panel-activity";
import { setPanelThreadListHidden } from "@/lib/panel-thread-list";
import { panelActivity, type PanelThread } from "@/lib/panel-threads";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { ThreadTarget } from "@/state/store";
import { openThread } from "@/state/thread-navigation";
import { threadUpdatedLabel, useRelativeNow } from "../SidebarThreadRow";
import { ICON_BUTTON, STATUS_BADGE, STATUS_LABEL } from "../ThreadListPane";

type ActivityRow = PanelThread & { botId: string; ownerName: string };

function Row({ row, now, onOpen }: { row: ActivityRow; now: number; onOpen: (row: ActivityRow) => void }) {
  const badge = STATUS_BADGE[row.status];
  const word = t(STATUS_LABEL[row.status]);
  return (
    <li>
      <button type="button" data-panel-thread={row.threadId} data-panel-owner={row.botId} data-status={row.status} data-unread={row.unread ? "" : undefined}
        onClick={() => onOpen(row)}
        className="flex w-full cursor-pointer flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left hover:bg-raised/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus">
        <span className="flex items-baseline justify-between gap-2">
          <span dir="auto" className={cn("min-w-0 truncate text-[0.8125rem] leading-5 text-ink", row.unread && "font-semibold")}>{row.title}</span>
          <span className="shrink-0 text-[0.75rem] leading-4 text-ink-secondary">{row.at > 0 ? threadUpdatedLabel(row.at, now) : ""}</span>
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-[0.75rem] leading-4 text-ink-secondary">
          {badge
            ? <span data-panel-status={row.status} className={cn("flex shrink-0 items-center gap-1", badge.tone)}><badge.icon size={12} aria-hidden="true" />{word}</span>
            : <span data-panel-status={row.status} className="sr-only">{word}</span>}
          {row.unread && <span className="sr-only">{t("panel.unread")}</span>}
          <span dir="auto" data-panel-owner-name="" className="min-w-0 flex-1 truncate">{row.ownerName}</span>
        </span>
      </button>
    </li>
  );
}

function Section({ name, label, rows, empty, now, onOpen }: { name: string; label: string; rows: ActivityRow[]; empty: string; now: number; onOpen: (row: ActivityRow) => void }) {
  const id = useId();
  return (
    <div data-panel-activity-section={name}>
      <h3 id={id} className="px-2.5 pb-1 pt-1 text-[0.75rem] font-medium text-ink-secondary">{label}</h3>
      {rows.length === 0
        ? <p data-panel-empty="" className="px-2.5 py-1 text-[0.8125rem] text-ink-secondary">{empty}</p>
        : <ul aria-labelledby={id} className="flex flex-col gap-0.5">{rows.map((row) => <Row key={`${row.botId}:${row.threadId}`} row={row} now={now} onOpen={onOpen} />)}</ul>}
    </div>
  );
}

/** Pane 2 of Panel while Activity is chosen in pane 1: the threads that wait on you or failed, in every bot and room,
 * then the threads you opened last. A row opens its bot or room in pane 1 and the thread in the chat. */
export function PanelActivityPane({ recent }: { recent: readonly ThreadTarget[] }) {
  const bots = useStoreSelector((state) => state.bots);
  const groups = useStoreSelector((state) => state.groups);
  const pendingQueued = useStoreSelector((state) => state.pendingQueued);
  const dispatch = useStoreDispatch();
  const now = useRelativeNow();
  const lists = panelActivity(bots, groups, recent, { pendingQueued });
  const open = (row: ActivityRow) => {
    closePanelActivity();
    openThread(dispatch, { botId: row.botId, threadId: row.threadId }, { bots, groups }, true);
  };
  return (
    <section data-panel-pane="threads" data-panel-activity="" aria-label={t("panel.activityList.aria")}
      className="flex h-full w-[280px] shrink-0 flex-col border-r border-ink/[0.07] bg-panel">
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 px-3">
        <h2 className="min-w-0 truncate text-[0.875rem] font-semibold text-ink">{t("panel.activityList.title")}</h2>
        <button type="button" aria-label={t("panel.hide")} title={t("panel.hide")} onClick={() => setPanelThreadListHidden(true)} className={ICON_BUTTON}>
          <PanelLeftClose size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
        <Section name="needsYou" label={t("panel.activityList.needsYou")} rows={lists.activity} empty={t("panel.activityList.empty")} now={now} onOpen={open} />
        <Section name="recent" label={t("panel.activityList.recent")} rows={lists.recent} empty={t("panel.activityList.recentEmpty")} now={now} onOpen={open} />
      </div>
    </section>
  );
}

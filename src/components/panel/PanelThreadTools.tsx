import { useEffect } from "react";
import { ArrowDownUp, Archive, CheckCheck, ListChecks } from "lucide-react";

import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { selectAll, type SelectableRow } from "@/lib/bulk-select";
import { PANEL_SORTS, type PanelSort } from "@/lib/panel-thread-actions";
import { BulkSelectBar, type BulkDeleteResult, type useBulkSelect } from "../BulkSelectBar";
import { SidebarPopoverMenu } from "../SidebarPopoverMenu";

const SORT_LABEL: Record<PanelSort, LocaleKey> = {
  recent: "panel.sort.recent",
  unread: "panel.sort.unread",
  title: "panel.sort.title",
};

const TOOL = "flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-[0.8125rem] text-ink-secondary hover:bg-raised hover:text-ink";

/** Sort and Select, under pane 2's search. */
export function PanelThreadTools({ sort, onSort, selecting, onSelect }: { sort: PanelSort; onSort: (sort: PanelSort) => void; selecting: boolean; onSelect: () => void }) {
  return (
    <div className="flex items-center gap-1">
      <SidebarPopoverMenu ariaLabel={t("panel.sort")} placement="below" triggerClassName="flex shrink-0 items-center" triggerTitle={t("panel.sort")}
        triggerLabel={t("panel.sort.current", { sort: t(SORT_LABEL[sort]) })}
        items={PANEL_SORTS.map((value) => ({ key: value, value, label: t(SORT_LABEL[value]), checked: value === sort, onSelect: () => onSort(value) }))}
        renderTrigger={() => <span data-panel-sort={sort} className={TOOL}><ArrowDownUp size={14} aria-hidden="true" />{t(SORT_LABEL[sort])}</span>} />
      {!selecting && <button type="button" data-panel-select="" onClick={onSelect} className={TOOL}><ListChecks size={14} aria-hidden="true" />{t("panel.select")}</button>}
    </div>
  );
}

/** Select mode's bar: Select all, Mark read, Archive (with Undo), and `BulkSelectBar`'s Delete, which asks first. Esc or Done leaves. */
export function PanelSelectBar({ bulk, rows, selected, unreadIds, maxDeletable, freshConversation, onMarkRead, onArchive, onDelete }: {
  bulk: ReturnType<typeof useBulkSelect>;
  rows: readonly SelectableRow[];
  selected: ReadonlySet<string>;
  unreadIds: ReadonlySet<string>;
  maxDeletable?: number;
  freshConversation: boolean;
  onMarkRead: (threadIds: string[]) => void;
  onArchive: (threadIds: string[]) => void;
  onDelete: (threadIds: string[]) => Promise<BulkDeleteResult>;
}) {
  const { finish } = bulk;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector("[role=alertdialog],[role=dialog]")) return;
      finish();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [finish]);
  const ids = [...selected];
  const archivable = ids.filter((id) => !rows.find((row) => row.threadId === id)?.archivedAt);
  const unread = ids.filter((id) => unreadIds.has(id));
  return (
    <div data-panel-select-bar="" className="shrink-0 border-t border-hairline/40 px-2 pt-1.5">
      <div role="toolbar" aria-label={t("panel.select")} className="flex flex-wrap items-center gap-1">
        <button type="button" onClick={() => bulk.setSelected(selectAll(rows))} className={TOOL}>{t("task.bulk.selectAll")}</button>
        <button type="button" data-panel-bulk="read" disabled={unread.length === 0} onClick={() => onMarkRead(unread)} className={`${TOOL} disabled:cursor-not-allowed disabled:opacity-40`}>
          <CheckCheck size={14} aria-hidden="true" />{t("panel.bulk.markRead")}
        </button>
        <button type="button" data-panel-bulk="archive" disabled={archivable.length === 0} onClick={() => { onArchive(archivable); bulk.setSelected(new Set()); }} className={`${TOOL} disabled:cursor-not-allowed disabled:opacity-40`}>
          <Archive size={14} aria-hidden="true" />{t("task.archive")}
        </button>
        <button type="button" data-panel-select-done="" onClick={finish} className={`${TOOL} ms-auto font-medium text-accent`}>{t("task.bulk.done")}</button>
      </div>
      <BulkSelectBar rows={rows} selected={selected} maxDeletable={maxDeletable} freshConversation={freshConversation} onChange={bulk.setSelected} onDelete={onDelete} />
    </div>
  );
}

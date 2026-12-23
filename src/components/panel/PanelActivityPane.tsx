import { PanelLeftClose, Search } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type FocusEvent as ReactFocusEvent } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { closePanelActivity } from "@/lib/panel-activity";
import { setPanelThreadListHidden } from "@/lib/panel-thread-list";
import { panelActivity, type PanelThread } from "@/lib/panel-threads";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { ThreadTarget } from "@/state/store";
import { openThread } from "@/state/thread-navigation";
import { openCommandPalette } from "../CommandPalette";
import { threadUpdatedLabel, useRelativeNow } from "../SidebarThreadRow";
import { focusPanelRow, ICON_BUTTON, panelRowName, RowGroup, RowListbox, STATUS_BADGE, STATUS_LABEL } from "../ThreadListPane";

type ActivityRow = PanelThread & { botId: string; ownerName: string };

/** A thread can be in both sections, so the section is part of its key. */
const rowKey = (section: string, row: ActivityRow) => `${section}:${row.botId}:${row.threadId}`;

function Row({ row, now, tabStop, onFocus, onOpen }: { row: ActivityRow; now: number; tabStop: boolean; onFocus: () => void; onOpen: () => void }) {
  const badge = STATUS_BADGE[row.status];
  return (
    <button type="button" role="option" tabIndex={tabStop ? 0 : -1} aria-selected={false} aria-label={panelRowName(row, now, row.ownerName)}
      data-panel-thread={row.threadId} data-panel-owner={row.botId} data-status={row.status} data-unread={row.unread ? "" : undefined}
      onFocus={onFocus} onClick={onOpen}
      className="flex w-full cursor-pointer flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left hover:bg-raised/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus">
      <span className="flex items-baseline justify-between gap-2">
        <span dir="auto" className={cn("min-w-0 truncate text-[0.8125rem] leading-5 text-ink", row.unread && "font-semibold")}>{row.title}</span>
        <span className="shrink-0 text-[0.75rem] leading-4 text-ink-secondary">{row.at > 0 ? threadUpdatedLabel(row.at, now) : ""}</span>
      </span>
      <span className="flex min-w-0 items-center gap-1.5 text-[0.75rem] leading-4 text-ink-secondary">
        {badge && <span data-panel-status={row.status} className={cn("flex shrink-0 items-center gap-1", badge.tone)}><badge.icon size={12} aria-hidden="true" />{t(STATUS_LABEL[row.status])}</span>}
        <span dir="auto" data-panel-owner-name="" className="min-w-0 flex-1 truncate">{row.ownerName}</span>
      </span>
    </button>
  );
}

function EmptySection({ name, label, text }: { name: string; label: string; text: string }) {
  return (
    <div data-panel-activity-section={name}>
      <h3 className="px-2.5 pb-1 pt-1 text-[0.75rem] font-medium text-ink-secondary">{label}</h3>
      <p data-panel-empty="" className="px-2.5 py-1 text-[0.8125rem] text-ink-secondary">{text}</p>
    </div>
  );
}

/** When the row that has focus leaves the list, focus goes to the same thread's other row, else to the row now in its place, else to the pane. */
function useKeepRowFocus() {
  const pane = useRef<HTMLElement>(null);
  const held = useRef<{ row: HTMLElement; at: number } | null>(null);
  const options = () => [...pane.current?.querySelectorAll<HTMLElement>("[role=option]") ?? []];
  useLayoutEffect(() => {
    if (!held.current) return;
    const { row, at } = held.current;
    const rows = options();
    if (row.isConnected) {
      held.current.at = rows.indexOf(row);
      return;
    }
    held.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const same = rows.find((other) => other.dataset.panelThread === row.dataset.panelThread && other.dataset.panelOwner === row.dataset.panelOwner);
    (same ?? rows[Math.min(at, rows.length - 1)] ?? pane.current)?.focus();
  });
  const onFocus = ({ target }: ReactFocusEvent<HTMLElement>) => {
    const at = options().indexOf(target);
    held.current = at === -1 ? null : { row: target, at };
  };
  const onBlur = ({ target }: ReactFocusEvent<HTMLElement>) => { if (target.isConnected) held.current = null; };
  return { ref: pane, onFocus, onBlur };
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
  const titleId = useId();
  const keepFocus = useKeepRowFocus();
  const [focused, setFocused] = useState<string>();
  const filled = [
    { name: "needsYou", label: t("panel.activityList.needsYou"), rows: lists.activity },
    { name: "recent", label: t("panel.activityList.recent"), rows: lists.recent },
  ].filter(({ rows }) => rows.length > 0);
  const keys = filled.flatMap(({ name, rows }) => rows.map((row) => rowKey(name, row)));
  const stop = focused !== undefined && keys.includes(focused) ? focused : keys[0];
  const open = (row: ActivityRow) => {
    closePanelActivity();
    openThread(dispatch, { botId: row.botId, threadId: row.threadId }, { bots, groups }, true);
    focusPanelRow(row.threadId);
  };
  return (
    <section {...keepFocus} tabIndex={-1} data-panel-pane="threads" data-panel-activity="" aria-label={t("panel.activityList.aria")}
      className="flex h-full w-[280px] shrink-0 flex-col border-r border-ink/[0.07] bg-panel">
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 px-3">
        <h2 id={titleId} className="min-w-0 truncate text-[0.875rem] font-semibold text-ink">{t("panel.activityList.title")}</h2>
        <div className="flex shrink-0 items-center gap-1">
          <button type="button" data-panel-header-search="" aria-label={t("sidebar.searchAria")} title={t("sidebar.searchAria")} onClick={openCommandPalette} className={cn(ICON_BUTTON, "hidden max-md:flex")}>
            <Search size={14} aria-hidden="true" />
          </button>
          <button type="button" aria-label={t("panel.hide")} title={t("panel.hide")} onClick={() => setPanelThreadListHidden(true)} className={ICON_BUTTON}>
            <PanelLeftClose size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
        {lists.activity.length === 0 && <EmptySection name="needsYou" label={t("panel.activityList.needsYou")} text={t("panel.activityList.empty")} />}
        {filled.length > 0 && <RowListbox labelledBy={titleId}>
          {filled.map(({ name, label, rows }) => (
            <RowGroup key={name} label={label} data-panel-activity-section={name}>
              {rows.map((row) => {
                const key = rowKey(name, row);
                return <Row key={key} row={row} now={now} tabStop={key === stop} onFocus={() => setFocused(key)} onOpen={() => open(row)} />;
              })}
            </RowGroup>
          ))}
        </RowListbox>}
        {lists.recent.length === 0 && <EmptySection name="recent" label={t("panel.activityList.recent")} text={t("panel.activityList.recentEmpty")} />}
      </div>
    </section>
  );
}

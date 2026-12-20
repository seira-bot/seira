import { ChevronLeft, PanelLeftClose, PanelLeftOpen, Plus } from "lucide-react";
import { useState } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { setPanelThreadListHidden } from "@/lib/panel-thread-list";
import { filterPanelThreads, PANEL_FILTERS, panelFilterCounts, panelThreads, type PanelFilter, type PanelThreadStatus } from "@/lib/panel-threads";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { openThread } from "@/state/thread-navigation";
import type { Bot, Group } from "@/state/store";
import { threadUpdatedLabel, useRelativeNow } from "./SidebarThreadRow";

const STATUS_LABEL: Record<PanelThreadStatus, LocaleKey> = {
  running: "panel.status.running",
  waiting: "panel.status.waiting",
  failed: "panel.status.failed",
  done: "panel.status.done",
};

const FILTER_LABEL: Record<PanelFilter, LocaleKey> = {
  all: "panel.filter.all",
  active: "panel.filter.active",
  waiting: "panel.filter.waiting",
  done: "panel.status.done",
};

const ICON_BUTTON = "flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";

/** The narrow strip that stands in for pane 2 while it is hidden. */
export function ThreadListRail() {
  return (
    <div data-panel-pane="threads-rail" className="flex h-full w-7 shrink-0 flex-col items-center border-r border-ink/[0.07] bg-panel pt-2">
      <button type="button" aria-expanded="false" aria-label={t("panel.show")} title={t("panel.show")} onClick={() => setPanelThreadListHidden(false)} className={cn(ICON_BUTTON, "size-6")}>
        <PanelLeftOpen size={14} aria-hidden="true" />
      </button>
    </div>
  );
}

/** Pane 2 of the Panel layout: the threads of the bot or room chosen in pane 1. */
export function ThreadListPane({ owner, onBack, onOpen }: { owner: Bot | Group; onBack?: () => void; onOpen?: () => void }) {
  const bots = useStoreSelector((state) => state.bots);
  const groups = useStoreSelector((state) => state.groups);
  const dispatch = useStoreDispatch();
  const now = useRelativeNow();
  const isRoom = "memberIds" in owner;
  const [filter, setFilter] = useState<PanelFilter>("all");
  const [search, setSearch] = useState("");
  const all = panelThreads(owner, bots);
  const counts = panelFilterCounts(all);
  const rows = filterPanelThreads(all, filter, search);
  const busy = isRoom && (Boolean(owner.busyBotId) || Boolean(owner.working));
  const open = (threadId: string) => openThread(dispatch, { botId: owner.id, threadId }, { bots, groups }, true);
  return (
    <section data-panel-pane="threads" aria-label={t("panel.threads.aria", { name: owner.name })}
      className={cn("flex h-full shrink-0 flex-col border-r border-ink/[0.07] bg-panel", onBack ? "w-full" : "w-[280px]")}>
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 px-3">
        {onBack && <button type="button" aria-label={t("app.openBotList")} onClick={onBack} className={ICON_BUTTON}>
          <ChevronLeft size={20} aria-hidden="true" />
        </button>}
        <h2 className="min-w-0 truncate text-[14px] font-semibold text-ink" title={owner.name}>{owner.name}</h2>
        <button type="button" data-panel-new-thread="" disabled={busy} title={t(busy ? "task.newBusy" : "task.newShort")}
          onClick={() => dispatch(isRoom ? { type: "newGroupTask", groupId: owner.id } : { type: "newTask", botId: owner.id })}
          className="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-40">
          <Plus size={14} aria-hidden="true" />{t("task.newShort")}
        </button>
        {!onBack && <button type="button" aria-label={t("panel.hide")} title={t("panel.hide")} onClick={() => setPanelThreadListHidden(true)} className={ICON_BUTTON}>
          <PanelLeftClose size={14} aria-hidden="true" />
        </button>}
      </div>
      <div className="flex shrink-0 flex-col gap-2 px-3 pb-2">
        <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} aria-label={t("panel.search")} placeholder={t("panel.search")} data-panel-search=""
          className="h-8 w-full rounded-lg bg-raised px-2.5 text-[13px] text-ink placeholder:text-ink-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus" />
        <div role="group" aria-label={t("panel.filters.aria")} className="flex flex-wrap gap-1">
          {PANEL_FILTERS.map((name) => (
            <button key={name} type="button" aria-pressed={filter === name} data-panel-filter={name} onClick={() => setFilter(name)}
              className={cn("flex h-7 cursor-pointer items-center gap-1 rounded-full px-2 text-[12px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus", filter === name ? "bg-ink text-panel" : "bg-raised text-ink-secondary hover:text-ink")}>
              {t(FILTER_LABEL[name])}<span className="tabular-nums">{counts[name]}</span>
            </button>
          ))}
        </div>
      </div>
      <ul className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pb-2">
        {rows.length === 0 && <li data-panel-empty="" className="px-2.5 py-2 text-[13px] text-ink-secondary">{t("panel.search.empty")}</li>}
        {rows.map((row) => (
          <li key={row.threadId}>
            <button type="button" data-panel-thread={row.threadId} data-status={row.status} aria-current={row.current ? "true" : undefined} onClick={() => { open(row.threadId); onOpen?.(); }}
              className={cn("flex w-full cursor-pointer flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus", row.current ? "bg-raised" : "hover:bg-raised/60")}>
              <span className="truncate text-[13px] leading-5 text-ink">{row.title}</span>
              <span className="flex items-center justify-between gap-2 text-[12px] leading-4 text-ink-secondary">
                <span data-panel-status={row.status} className={cn(row.status === "waiting" && "text-warning", row.status === "running" && "text-success", row.status === "failed" && "text-danger")}>{t(STATUS_LABEL[row.status])}</span>
                <span>{row.at > 0 ? threadUpdatedLabel(row.at, now) : ""}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

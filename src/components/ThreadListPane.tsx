import { ChevronLeft, ChevronRight, CircleAlert, CircleX, Clock, Loader2, Lock, PanelLeftClose, PanelLeftOpen, Plus, type LucideIcon } from "lucide-react";
import { useId, useState } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { setPanelThreadListHidden } from "@/lib/panel-thread-list";
import { openMessages, ownerTasks, panelThreadPreview, panelThreads, shownThreadId, type PanelThread } from "@/lib/panel-threads";
import { PANEL_SECTIONS, type PanelSection, type ThreadStatus } from "@/lib/thread-status";
import { useRecentMessages } from "@/lib/thread-recent-messages";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { openThread } from "@/state/thread-navigation";
import type { Bot, Group } from "@/state/store";
import { threadRecency, threadUpdatedLabel, useRelativeNow } from "./SidebarThreadRow";

const STATUS_LABEL: Record<ThreadStatus, LocaleKey> = {
  running: "panel.status.running",
  waiting: "panel.status.waiting",
  queued: "panel.status.queued",
  idle: "panel.status.idle",
  closed: "panel.status.closed",
  failed: "panel.status.failed",
};

const STATUS_BADGE: Partial<Record<ThreadStatus, { icon: LucideIcon; tone: string }>> = {
  running: { icon: Loader2, tone: "text-success" },
  waiting: { icon: CircleAlert, tone: "text-warning" },
  queued: { icon: Clock, tone: "text-ink-secondary" },
  closed: { icon: Lock, tone: "text-ink-secondary" },
  failed: { icon: CircleX, tone: "text-danger" },
};

const SECTION_LABEL: Record<PanelSection, LocaleKey> = {
  pinned: "panel.section.pinned",
  needsYou: "panel.section.needsYou",
  inProgress: "panel.section.inProgress",
  recent: "panel.section.recent",
  archived: "panel.section.archived",
  snoozed: "panel.section.snoozed",
};

const FOLDED: readonly PanelSection[] = ["archived", "snoozed"];
const PREVIEWS_FETCHED = 60;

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

type Row = PanelThread & { preview: string };

function ThreadRow({ row, now, onOpen }: { row: Row; now: number; onOpen: (threadId: string) => void }) {
  const badge = STATUS_BADGE[row.status];
  const word = t(STATUS_LABEL[row.status]);
  return (
    <li>
      <button type="button" data-panel-thread={row.threadId} data-status={row.status} data-unread={row.unread ? "" : undefined} aria-current={row.current ? "true" : undefined} onClick={() => onOpen(row.threadId)}
        className={cn("flex w-full cursor-pointer flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus", row.current ? "bg-raised" : "hover:bg-raised/60")}>
        <span className="flex items-baseline justify-between gap-2">
          <span dir="auto" className={cn("min-w-0 truncate text-[13px] leading-5 text-ink", row.unread && "font-semibold")}>{row.title}</span>
          <span className="shrink-0 text-[12px] leading-4 text-ink-secondary">{row.at > 0 ? threadUpdatedLabel(row.at, now) : ""}</span>
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-[12px] leading-4 text-ink-secondary">
          {badge
            ? <span data-panel-status={row.status} className={cn("flex shrink-0 items-center gap-1", badge.tone)}><badge.icon size={12} aria-hidden="true" />{word}</span>
            : <span data-panel-status={row.status} className="sr-only">{word}</span>}
          {row.unread && <span className="sr-only">{t("panel.unread")}</span>}
          {row.preview && <span dir="auto" data-panel-preview="" className="min-w-0 flex-1 truncate">{row.preview}</span>}
        </span>
      </button>
    </li>
  );
}

function FoldedSection({ section, rows, now, onOpen }: { section: PanelSection; rows: Row[]; now: number; onOpen: (threadId: string) => void }) {
  const [open, setOpen] = useState(false);
  const list = useId();
  if (rows.length === 0) return null;
  return (
    <div data-panel-section={section}>
      <button type="button" aria-expanded={open} aria-controls={list} onClick={() => setOpen((value) => !value)}
        className="flex h-8 w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 text-left text-[12px] font-medium text-ink-secondary hover:bg-raised/60 hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus">
        <ChevronRight size={12} aria-hidden="true" className={cn("shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90")} />
        {t(SECTION_LABEL[section], { count: rows.length })}
      </button>
      {open && <ul id={list} className="flex flex-col gap-0.5">{rows.map((row) => <ThreadRow key={row.threadId} row={row} now={now} onOpen={onOpen} />)}</ul>}
    </div>
  );
}

/** Pane 2 of the Panel layout: the threads of the bot or room chosen in pane 1. */
export function ThreadListPane({ owner, onBack, onOpen }: { owner: Bot | Group; onBack?: () => void; onOpen?: () => void }) {
  const bots = useStoreSelector((state) => state.bots);
  const groups = useStoreSelector((state) => state.groups);
  const instances = useStoreSelector((state) => state.instances);
  const pendingQueued = useStoreSelector((state) => state.pendingQueued);
  const dispatch = useStoreDispatch();
  const now = useRelativeNow();
  const headingId = useId();
  const isRoom = "memberIds" in owner;
  const [search, setSearch] = useState("");
  const tasks = ownerTasks(owner);
  const fetchedFor = tasks.filter((task) => task.archivedAt === undefined).sort((a, b) => threadRecency(b) - threadRecency(a)).slice(0, PREVIEWS_FETCHED);
  const messagesOf = useRecentMessages(shownThreadId(owner), openMessages(owner), fetchedFor);
  const needle = search.trim().toLowerCase();
  const rows: Row[] = panelThreads(owner, { bots, pendingQueued, messagesOf })
    .map((row) => ({ ...row, preview: panelThreadPreview(owner, row.threadId, messagesOf(row.threadId), bots, instances) }))
    .filter((row) => !needle || row.title.toLowerCase().includes(needle) || row.preview.toLowerCase().includes(needle));
  const busy = isRoom && (Boolean(owner.busyBotId) || Boolean(owner.working));
  const open = (threadId: string) => { openThread(dispatch, { botId: owner.id, threadId }, { bots, groups }, true); onOpen?.(); };
  const inSection = (section: PanelSection) => rows.filter((row) => row.section === section);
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
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
        {rows.length === 0 && <p data-panel-empty="" className="px-2.5 py-2 text-[13px] text-ink-secondary">{t("panel.search.empty")}</p>}
        {PANEL_SECTIONS.map((section) => {
          const shown = inSection(section);
          if (shown.length === 0) return null;
          const id = `${headingId}-${section}`;
          return (
            <div key={section} data-panel-section={section}>
              <h3 id={id} className="px-2.5 pb-1 pt-1 text-[12px] font-medium text-ink-secondary">{t(SECTION_LABEL[section])}</h3>
              <ul aria-labelledby={id} className="flex flex-col gap-0.5">{shown.map((row) => <ThreadRow key={row.threadId} row={row} now={now} onOpen={open} />)}</ul>
            </div>
          );
        })}
        {FOLDED.map((section) => <FoldedSection key={section} section={section} rows={inSection(section)} now={now} onOpen={open} />)}
      </div>
    </section>
  );
}

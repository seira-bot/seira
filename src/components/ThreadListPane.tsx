import { Archive, Check, ChevronLeft, ChevronRight, CircleAlert, CirclePlay, CircleX, Clock, History, Loader2, Lock, MoreHorizontal, PanelLeftClose, PanelLeftOpen, Pin, PinOff, Plus, Search, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";

import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { usePanelPhone } from "@/lib/panel-sidebar";
import { setPanelThreadListHidden } from "@/lib/panel-thread-list";
import { openMessages, ownerTasks, panelThreadPreview, panelThreads, shownThreadId, type PanelThread } from "@/lib/panel-threads";
import { PANEL_SECTIONS, type PanelSection, type ThreadStatus } from "@/lib/thread-status";
import { offerPanelUndo, panelThreadOps, selectableRow, sortPanelRows, type PanelSort } from "@/lib/panel-thread-actions";
import { opensRowMenuFromKey } from "@/lib/bulk-select";
import { shortcutLetter } from "@/lib/keyboard-shortcuts";
import { listboxStep } from "@/lib/listbox-keys";
import { localizedRelativeTime } from "@/lib/relative-time";
import { singleKeyAllowed, useSingleKeyShortcuts } from "@/lib/single-key-shortcuts";
import { useRecentMessages } from "@/lib/thread-recent-messages";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { openThread } from "@/state/thread-navigation";
import type { Bot, Group } from "@/state/store";
import { threadRecency, threadUpdatedLabel, useRelativeNow } from "./SidebarThreadRow";
import { deleteThreadsInBulk, useBulkSelect } from "./BulkSelectBar";
import { openCommandPalette } from "./CommandPalette";
import { PanelDeleteDialog, PanelRenameDialog, PanelThreadMenu } from "./panel/PanelThreadMenu";
import { PanelSelectBar, PanelThreadTools } from "./panel/PanelThreadTools";
import { useLongPress } from "./tile-long-press";

export const STATUS_LABEL: Record<ThreadStatus, LocaleKey> = {
  running: "panel.status.running",
  waiting: "panel.status.waiting",
  queued: "panel.status.queued",
  idle: "panel.status.idle",
  closed: "panel.status.closed",
  failed: "panel.status.failed",
};

export const STATUS_BADGE: Partial<Record<ThreadStatus, { icon: LucideIcon; tone: string }>> = {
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

export const SECTION_ICON = {
  pinned: { icon: Pin, tone: "text-ink-secondary" },
  needsYou: { icon: CircleAlert, tone: "text-warning" },
  inProgress: { icon: CirclePlay, tone: "text-success" },
  recent: { icon: History, tone: "text-ink-secondary" },
} satisfies Partial<Record<PanelSection, { icon: LucideIcon; tone: string }>>;

const FOLDED: readonly PanelSection[] = ["archived", "snoozed"];
const PREVIEWS_FETCHED = 60;

export const ICON_BUTTON = "flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";

/** The narrow strip that stands in for pane 2 while it is hidden. */
export function ThreadListRail() {
  return (
    <div data-panel-pane="threads-rail" className="flex h-full w-8 shrink-0 flex-col items-center border-r border-ink/[0.07] bg-panel pt-2">
      <button type="button" aria-expanded="false" aria-label={t("panel.show")} title={t("panel.show")} onClick={() => setPanelThreadListHidden(false)} className={cn(ICON_BUTTON, "size-7")}>
        <PanelLeftOpen size={14} aria-hidden="true" />
      </button>
    </div>
  );
}

type Row = PanelThread & { preview: string };

export const RUNNING_ROW = "relative before:absolute before:inset-y-2 before:start-0 before:w-[3px] before:rounded-full before:bg-success before:content-['']";

export function PanelRowStatus({ row }: { row: PanelThread }) {
  const badge = STATUS_BADGE[row.status];
  const word = t(STATUS_LABEL[row.status]);
  return (
    <>
      {badge
        ? <span data-panel-status={row.status} className={cn("flex shrink-0 items-center gap-1", badge.tone)}><badge.icon size={12} aria-hidden="true" className={cn(row.status === "running" && "animate-spin motion-reduce:animate-none")} />{word}</span>
        : <span data-panel-status={row.status} className="sr-only">{word}</span>}
      {row.unreadAnswer && <span data-panel-unread-answer="" className="flex shrink-0 items-center gap-1 font-medium text-ink"><span aria-hidden="true" className="size-2 rounded-full bg-accent-text" />{t("panel.row.unreadAnswer")}</span>}
    </>
  );
}

/** What a row can do; `selecting` turns the row into a checkbox. */
interface RowHandlers {
  phone: boolean;
  onOpen: (threadId: string) => void;
  selecting: boolean;
  picked: ReadonlySet<string>;
  onPick: (threadId: string, shiftKey: boolean) => void;
  onMenu: (row: Row, x: number, y: number) => void;
  onPin: (row: Row) => void;
  onArchive: (row: Row) => void;
  onRename: (row: Row) => void;
  onDelete: (row: Row) => void;
  onFocusRow: (threadId: string) => void;
}

const HOVER_ONLY = "hidden group-hover/row:flex group-focus-within/row:flex";
const ROW_ACTION = "size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-ink-secondary hover:bg-panel hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus";

export function panelRowName(row: PanelThread, now: number, ownerName = ""): string {
  return [
    row.title,
    ownerName,
    t(STATUS_LABEL[row.status]),
    row.at > 0 ? localizedRelativeTime(row.at, activeLocale(), now) : "",
    row.unread ? t(row.unreadAnswer ? "panel.row.unreadAnswer" : "panel.row.unread") : "",
    row.pinned ? t("panel.row.pinned") : "",
  ].filter(Boolean).join(", ");
}

function ThreadRow({ row, now, handlers, tabStop }: { row: Row; now: number; handlers: RowHandlers; tabStop: boolean }) {
  const { phone, onOpen, selecting, picked, onPick, onMenu, onPin, onArchive, onRename, onDelete, onFocusRow } = handlers;
  const previewId = useId();
  const running = row.status === "running";
  const checked = picked.has(row.threadId);
  const openMenuAt = (element: HTMLElement) => { const box = element.getBoundingClientRect(); onMenu(row, box.left, box.bottom); };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (opensRowMenuFromKey(event.key, event.shiftKey, selecting)) { event.preventDefault(); openMenuAt(event.currentTarget); }
    else if (!selecting && event.key === "F2") { event.preventDefault(); onRename(row); }
    else if (!selecting && event.key === "Delete" && !running) { event.preventDefault(); onDelete(row); }
  };
  const button = useRef<HTMLButtonElement>(null);
  const press = useLongPress(() => { if (phone && !selecting && button.current) openMenuAt(button.current); });
  const onContextMenu = (event: ReactMouseEvent) => {
    if (selecting) return;
    event.preventDefault();
    if (!phone || press.claim()) onMenu(row, event.clientX, event.clientY);
  };
  const onClick = (event: ReactMouseEvent) => {
    if (phone && !selecting && event.detail > 0 && press.dropsLift()) return;
    if (!selecting) onOpen(row.threadId);
    else if (!running) onPick(row.threadId, event.shiftKey);
  };
  return (
    <div role="none" className="group/row relative">
      <button ref={button} type="button" role="option" tabIndex={tabStop ? 0 : -1} aria-selected={selecting ? checked : Boolean(row.current)} aria-disabled={(selecting && running) || undefined}
        aria-label={panelRowName(row, now)} aria-describedby={row.preview ? previewId : undefined} aria-current={row.current && !selecting ? "true" : undefined}
        data-panel-thread={row.threadId} data-status={row.status} data-unread={row.unread ? "" : undefined}
        onFocus={() => onFocusRow(row.threadId)}
        {...(phone ? press.handlers : {})} onClick={onClick} onKeyDown={onKeyDown} onContextMenu={onContextMenu}
        className={cn("flex w-full cursor-pointer items-start gap-2 rounded-lg px-2.5 py-2 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus", selecting && checked ? "bg-accent/10" : row.current && !selecting ? "bg-raised" : "hover:bg-raised/60", selecting && running && "cursor-not-allowed opacity-60", running && RUNNING_ROW,
          phone && "min-h-12 select-none items-center [-webkit-touch-callout:none]", phone && !selecting && "pe-12")}>
        {selecting && <span aria-hidden="true" className={cn("mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-[4px] border", checked ? "border-accent bg-accent text-white" : "border-ink-tertiary")}>{checked && <Check size={11} strokeWidth={3} />}</span>}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className={cn("flex items-baseline justify-between gap-2", !selecting && !phone && "touch:pe-7 group-hover/row:pe-[88px] group-focus-within/row:pe-[88px]")}>
            <span dir="auto" className={cn("min-w-0 truncate text-[0.8125rem] leading-5 text-ink", row.unread && "font-semibold")}>{row.title}</span>
            <span className={cn("shrink-0 text-[0.75rem] leading-4 text-ink-secondary", !selecting && !phone && "group-hover/row:invisible group-focus-within/row:invisible")}>{row.at > 0 ? threadUpdatedLabel(row.at, now) : ""}</span>
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-[0.75rem] leading-4 text-ink-secondary">
            <PanelRowStatus row={row} />
            {row.preview && <span id={previewId} dir="auto" data-panel-preview="" className="min-w-0 flex-1 truncate">{row.preview}</span>}
          </span>
        </span>
      </button>
      {!selecting && <span data-panel-row-actions="" aria-hidden="true" className={cn("absolute flex items-center gap-0.5", phone ? "end-0.5 top-1/2 -translate-y-1/2" : "end-1.5 top-1")}>
        {!phone && <button type="button" tabIndex={-1} data-panel-row-pin="" aria-label={t(row.pinned ? "panel.action.unpinNamed" : "panel.action.pinNamed", { title: row.title })} title={t(row.pinned ? "sidebar.bot.unpin" : "sidebar.bot.pin")} onClick={() => onPin(row)} className={cn(ROW_ACTION, HOVER_ONLY)}>
          {row.pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
        </button>}
        {!phone && row.section !== "archived" && !running && <button type="button" tabIndex={-1} data-panel-row-archive="" aria-label={t("panel.action.archiveNamed", { title: row.title })} title={t("task.archive")} onClick={() => onArchive(row)} className={cn(ROW_ACTION, HOVER_ONLY)}>
          <Archive size={14} aria-hidden="true" />
        </button>}
        <button type="button" tabIndex={-1} data-panel-row-menu="" aria-haspopup="menu" aria-label={t("task.actions", { title: row.title })} title={t("task.actions", { title: row.title })} onClick={(event) => openMenuAt(event.currentTarget)} className={cn(ROW_ACTION, phone ? "flex size-11" : [HOVER_ONLY, "touch:flex"])}>
          <MoreHorizontal size={phone ? 18 : 14} aria-hidden="true" />
        </button>
      </span>}
    </div>
  );
}

/** One Tab stop per list: ↑/↓/Home/End move between its options, Enter or Space opens one. */
export function RowListbox({ label, labelledBy, id, multiselectable, className, children }: { label?: string; labelledBy?: string; id?: string; multiselectable?: boolean; className?: string; children: ReactNode }) {
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !(event.target instanceof HTMLElement)) return;
    const next = listboxStep(event.currentTarget, event.target, event.key);
    if (!next) return;
    event.preventDefault();
    next.focus();
  };
  return (
    <div role="listbox" id={id} aria-label={label} aria-labelledby={labelledBy} aria-multiselectable={multiselectable || undefined} aria-orientation="vertical"
      onKeyDown={onKeyDown} className={cn("flex flex-col gap-2", className)}>
      {children}
    </div>
  );
}

export function SectionLabel({ section, label, labelId, count }: { section: keyof typeof SECTION_ICON; label: string; labelId?: string; count?: number }) {
  const { icon: Icon, tone } = SECTION_ICON[section];
  return (
    <span className="flex items-center gap-1.5 px-2.5 pb-1 pt-1 text-[0.75rem] font-semibold text-ink">
      <Icon size={13} aria-hidden="true" className={cn("shrink-0", tone)} />
      <span id={labelId} className="min-w-0 truncate">{label}</span>
      {count !== undefined && <span aria-hidden="true" data-panel-section-count="" className="font-medium tabular-nums text-ink-secondary">{count}</span>}
    </span>
  );
}

export const SECTION_DIVIDER = "not-first:mt-1 not-first:border-t not-first:border-ink/10 not-first:pt-2";

export function RowGroup({ section, label, count, children, ...attributes }: { section: keyof typeof SECTION_ICON; label: string; count: number; children: ReactNode } & Record<`data-${string}`, string>) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} {...attributes} className={cn("flex flex-col gap-0.5", SECTION_DIVIDER)}>
      <div role="presentation" data-panel-section-label=""><SectionLabel section={section} label={label} labelId={id} count={count} /></div>
      {children}
    </div>
  );
}

/** Waits a frame, so the row can be one that this change draws. */
export function focusPanelRow(threadId: string): void {
  requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-panel-pane="threads"] [data-panel-thread="${CSS.escape(threadId)}"]`)?.focus());
}

function FoldedSection({ section, rows, now, handlers, stopOf }: { section: PanelSection; rows: Row[]; now: number; handlers: RowHandlers; stopOf: (rows: Row[]) => string | undefined }) {
  const [open, setOpen] = useState(false);
  const list = useId();
  const button = useId();
  if (rows.length === 0) return null;
  const stop = stopOf(rows);
  return (
    <div data-panel-section={section}>
      <button type="button" id={button} aria-expanded={open} aria-controls={list} onClick={() => setOpen((value) => !value)}
        className="flex h-8 w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 text-left text-[0.75rem] font-medium text-ink-secondary hover:bg-raised/60 hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus">
        <ChevronRight size={12} aria-hidden="true" className={cn("shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90")} />
        {t(SECTION_LABEL[section], { count: rows.length })}
      </button>
      {open && <RowListbox id={list} labelledBy={button} multiselectable={handlers.selecting}>
        <div role="none" className="flex flex-col gap-0.5">{rows.map((row) => <ThreadRow key={row.threadId} row={row} now={now} handlers={handlers} tabStop={row.threadId === stop} />)}</div>
      </RowListbox>}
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
  const phone = usePanelPhone();
  const isRoom = "memberIds" in owner;
  const [search, setSearch] = useState("");
  const tasks = ownerTasks(owner);
  const fetchedFor = tasks.filter((task) => task.archivedAt === undefined).sort((a, b) => threadRecency(b) - threadRecency(a)).slice(0, PREVIEWS_FETCHED);
  const messagesOf = useRecentMessages(shownThreadId(owner), openMessages(owner), fetchedFor);
  const needle = search.trim().toLowerCase();
  const [sort, setSort] = useState<PanelSort>("recent");
  const [menu, setMenu] = useState<{ row: Row; x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState<Row | null>(null);
  const [deleting, setDeleting] = useState<Row | null>(null);
  const bulk = useBulkSelect();
  const [focused, setFocused] = useState<string>();
  const searchBox = useRef<HTMLInputElement>(null);
  const singleKeys = useSingleKeyShortcuts();
  const ops = useMemo(() => panelThreadOps(owner, dispatch), [owner, dispatch]);
  const rows: Row[] = sortPanelRows(panelThreads(owner, { bots, pendingQueued, messagesOf })
    .map((row) => ({ ...row, preview: panelThreadPreview(owner, row.threadId, messagesOf(row.threadId), bots, instances) }))
    .filter((row) => !needle || row.title.toLowerCase().includes(needle) || row.preview.toLowerCase().includes(needle)), sort);
  const busy = isRoom && (Boolean(owner.busyBotId) || Boolean(owner.working));
  const open = (threadId: string) => { openThread(dispatch, { botId: owner.id, threadId }, { bots, groups }, true); onOpen?.(); };
  const inSection = (section: PanelSection) => rows.filter((row) => row.section === section);
  const shownOrder = [...PANEL_SECTIONS, ...FOLDED].flatMap(inSection);
  const selectable = shownOrder.map(selectableRow);
  const picked = bulk.forRows(selectable);
  const stopOf = (list: Row[]) => (list.find((row) => row.threadId === focused) ?? list.find((row) => row.current) ?? list[0])?.threadId;
  const newThread = () => dispatch(isRoom ? { type: "newGroupTask", groupId: owner.id } : { type: "newTask", botId: owner.id });
  const onPaneKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (busy || event.shiftKey || shortcutLetter(event) !== "n" || !singleKeyAllowed(event.nativeEvent)) return;
    event.preventDefault();
    newThread();
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "/" || !singleKeyAllowed(event) || document.querySelector("[aria-modal=true], dialog[open]")) return;
      event.preventDefault();
      searchBox.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const selecting = useRef(bulk.active);
  useEffect(() => {
    const left = selecting.current && !bulk.active;
    selecting.current = bulk.active;
    const active = document.activeElement;
    if (left && (!active || active === document.body || !active.isConnected)) document.querySelector<HTMLElement>("[data-panel-pane=threads] [data-panel-select]")?.focus();
  }, [bulk.active]);
  const focusRowAfter = (threadId: string) => {
    const at = shownOrder.findIndex((row) => row.threadId === threadId);
    const next = shownOrder.slice(at + 1).concat(shownOrder.slice(0, Math.max(0, at)).reverse()).find((row) => row.threadId !== threadId && row.section !== "archived");
    requestAnimationFrame(() => {
      const target = next && document.querySelector<HTMLElement>(`[data-panel-thread="${CSS.escape(next.threadId)}"]`);
      (target ?? document.querySelector<HTMLElement>("[data-panel-search]"))?.focus();
    });
    return next;
  };
  const leaveRow = (row: Row) => {
    const next = focusRowAfter(row.threadId);
    if (row.current && next) open(next.threadId);
  };
  // On a phone the neighbour would open as the next step, so the person and the Undo bar stay in this list.
  const setAside = (row: Row) => { if (phone) focusRowAfter(row.threadId); else leaveRow(row); };
  const archive = (row: Row) => {
    setAside(row);
    ops.archive(row.threadId, true);
    offerPanelUndo(t("panel.undo.archived", { title: row.title }), () => { ops.archive(row.threadId, false); focusPanelRow(row.threadId); });
  };
  const snooze = (row: Row) => {
    setAside(row);
    ops.snooze?.(row.threadId, true);
    offerPanelUndo(t("panel.undo.snoozed", { title: row.title }), () => { ops.snooze?.(row.threadId, false); focusPanelRow(row.threadId); });
  };
  const archiveMany = (threadIds: string[]) => {
    for (const threadId of threadIds) ops.archive(threadId, true);
    offerPanelUndo(t("panel.undo.archivedMany", { count: threadIds.length }), () => { for (const threadId of threadIds) ops.archive(threadId, false); });
  };
  const closeMenu = useCallback(() => setMenu(null), []);
  const handlers: RowHandlers = {
    phone, onOpen: open, selecting: bulk.active, picked, onPick: (threadId, shiftKey) => bulk.toggle({ threadId }, shiftKey),
    onMenu: (row, x, y) => setMenu({ row, x, y }), onPin: (row) => ops.pin(row.threadId, row.title, !row.pinned),
    onArchive: archive, onRename: setRenaming, onDelete: setDeleting, onFocusRow: setFocused,
  };
  const listed = PANEL_SECTIONS.flatMap(inSection);
  const stop = stopOf(listed);
  const ownTask = (threadId: string) => (owner.tasks as ReadonlyArray<{ threadId: string; projectId?: string }> | undefined)?.find((task) => task.threadId === threadId);
  return (
    <section data-panel-pane="threads" aria-label={t("panel.threads.aria", { name: owner.name })} onKeyDown={onPaneKeyDown}
      className={cn("flex h-full shrink-0 flex-col border-r border-ink/[0.07] bg-panel", onBack ? "w-full" : "w-[280px]")}>
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 px-3">
        {onBack && <button type="button" aria-label={t("app.openBotList")} onClick={onBack} className={ICON_BUTTON}>
          <ChevronLeft size={20} aria-hidden="true" />
        </button>}
        <h2 className="min-w-0 truncate text-[0.875rem] font-semibold text-ink" title={owner.name}>{owner.name}</h2>
        {onBack && <button type="button" data-panel-header-search="" aria-label={t("sidebar.searchAria")} title={t("sidebar.searchAria")} onClick={openCommandPalette} className={ICON_BUTTON}>
          <Search size={14} aria-hidden="true" />
        </button>}
        <button type="button" data-panel-new-thread="" disabled={busy} title={t(busy ? "task.newBusy" : "task.newShort")} aria-keyshortcuts={singleKeys ? "N" : undefined}
          onClick={newThread}
          className="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-[0.8125rem] text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-40">
          <Plus size={14} aria-hidden="true" />{t("task.newShort")}
        </button>
        {!onBack && <button type="button" aria-label={t("panel.hide")} title={t("panel.hide")} onClick={() => setPanelThreadListHidden(true)} className={ICON_BUTTON}>
          <PanelLeftClose size={14} aria-hidden="true" />
        </button>}
      </div>
      <div className="flex shrink-0 flex-col gap-2 px-3 pb-2">
        <input ref={searchBox} type="search" value={search} aria-keyshortcuts={singleKeys ? "/" : undefined} onChange={(event) => setSearch(event.target.value)} aria-label={t("panel.search")} placeholder={t("panel.search")} data-panel-search=""
          className="h-8 max-md:h-11 w-full rounded-lg bg-raised px-2.5 text-[0.8125rem] text-ink placeholder:text-ink-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus" />
        <PanelThreadTools sort={sort} onSort={setSort} selecting={bulk.active} onSelect={bulk.start} />
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
        <div role="status">{rows.length === 0 && <p data-panel-empty="" className="px-2.5 py-2 text-[0.8125rem] text-ink-secondary">{t("panel.search.empty")}</p>}</div>
        {phone && rows.length > 0 && <p className="sr-only">{t("panel.holdHint")}</p>}
        {listed.length > 0 && <RowListbox label={t("panel.list")} multiselectable={bulk.active}>
          {PANEL_SECTIONS.map((section) => {
            const shown = inSection(section);
            if (shown.length === 0) return null;
            return (
              <RowGroup key={section} section={section} label={t(SECTION_LABEL[section])} count={shown.length} data-panel-section={section}>
                {shown.map((row) => <ThreadRow key={row.threadId} row={row} now={now} handlers={handlers} tabStop={row.threadId === stop} />)}
              </RowGroup>
            );
          })}
        </RowListbox>}
        {rows.length > listed.length && <div className={cn("flex flex-col gap-2", listed.length > 0 && SECTION_DIVIDER)}>
          {FOLDED.map((section) => <FoldedSection key={section} section={section} rows={inSection(section)} now={now} handlers={handlers} stopOf={stopOf} />)}
        </div>}
      </div>
      {bulk.active && <PanelSelectBar bulk={bulk} rows={selectable} selected={picked} unreadIds={new Set(rows.filter((row) => row.unread).map((row) => row.threadId))}
        maxDeletable={isRoom ? Math.max(0, tasks.length - 1) : undefined} freshConversation={!isRoom}
        onMarkRead={(threadIds) => { for (const threadId of threadIds) ops.markRead(threadId); }} onArchive={archiveMany}
        onDelete={(threadIds) => deleteThreadsInBulk(isRoom ? { groupId: owner.id } : { botId: owner.id }, threadIds, dispatch)} />}
      {menu && <PanelThreadMenu sheet={phone} row={menu.row} owner={owner} bots={bots} dispatch={dispatch} at={{ x: menu.x, y: menu.y }} ops={ops} folders={isRoom ? undefined : owner.projects} folderId={ownTask(menu.row.threadId)?.projectId}
        onClose={closeMenu} onRename={() => setRenaming(menu.row)} onArchive={() => archive(menu.row)} onSnooze={ops.snooze ? () => snooze(menu.row) : undefined} onDelete={() => setDeleting(menu.row)} />}
      {renaming && <PanelRenameDialog title={renaming.title} onSave={(title) => ops.rename(renaming.threadId, title)} onClose={() => setRenaming(null)} />}
      {deleting && <PanelDeleteDialog title={deleting.title} canArchive={deleting.section !== "archived"} onClose={() => setDeleting(null)}
        onArchive={() => archive(deleting)} onDelete={() => { leaveRow(deleting); ops.delete(deleting.threadId); }} />}
    </section>
  );
}

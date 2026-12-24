import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Archive, ArchiveRestore, BellOff, CheckCheck, Clock, Flag, FlagOff, FolderInput, Mail, Pencil, Pin, PinOff, Trash2 } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { PanelThread } from "@/lib/panel-threads";
import type { PanelThreadOps } from "@/lib/panel-thread-actions";
import type { Action, Bot, BotProject, Group } from "@/state/store";
import { useTrackAction } from "@/state/thread-tracking";
import { ConfirmDialog } from "../ConfirmDialog";
import { PanelActionSheet } from "./PanelActionSheet";
import { MENU_HEADING, MENU_ROW, MENU_SEPARATOR, MENU_SHEET } from "../menu-recipe";

const EDGE = 8;
const WIDTH = 232;

/** The keys that move between items of an open menu, as WAI-ARIA's menu pattern lists them. */
function moveFocus(event: ReactKeyboardEvent<HTMLElement>): boolean {
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>("[role^=menuitem]:not([aria-disabled=true])")];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = event.key === "ArrowDown" ? (at + 1) % items.length
    : event.key === "ArrowUp" ? (at - 1 + items.length) % items.length
    : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : -1;
  if (next < 0 || items.length === 0) return false;
  items[next]!.focus();
  return true;
}

export interface PanelThreadMenuProps {
  row: PanelThread;
  owner: Bot | Group;
  bots: readonly Bot[];
  dispatch: (action: Action) => void;
  at: { x: number; y: number };
  ops: PanelThreadOps;
  folders?: readonly BotProject[];
  folderId?: string;
  onRename: () => void;
  onArchive: () => void;
  onSnooze?: () => void;
  onDelete: () => void;
  onClose: () => void;
  /** On a phone the items are in a sheet from the bottom. */
  sheet?: boolean;
}

const threadRow = (threadId: string) => document.querySelector<HTMLElement>(`[data-panel-thread="${CSS.escape(threadId)}"]`);

/** A pane 2 row's menu: the row •••, a right-click, touch and hold on a phone, Shift+F10 or the Menu key open it. */
export function PanelThreadMenu({ row, owner, bots, dispatch, at, ops, folders, folderId, onRename, onArchive, onSnooze, onDelete, onClose, sheet = false }: PanelThreadMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ left: at.x, top: at.y });
  const archived = row.section === "archived";
  const snoozed = row.section === "snoozed";
  const running = row.status === "running";
  const track = useTrackAction(owner, row.threadId, bots, dispatch);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setPlace({
      left: Math.max(EDGE, Math.min(at.x, window.innerWidth - WIDTH - EDGE)),
      top: Math.max(EDGE, Math.min(at.y, window.innerHeight - el.offsetHeight - EDGE)),
    });
    el.querySelector<HTMLElement>("[role^=menuitem]:not([aria-disabled=true])")?.focus();
  }, [at.x, at.y]);
  useEffect(() => sheet ? undefined : () => {
    const active = document.activeElement;
    if (active && active !== document.body && !ref.current?.contains(active) && active.isConnected) return;
    threadRow(row.threadId)?.focus();
  }, [row.threadId, sheet]);
  useEffect(() => {
    if (sheet) return;
    const outside = (event: MouseEvent) => { if (event.target instanceof Node && !ref.current?.contains(event.target)) onClose(); };
    window.addEventListener("mousedown", outside);
    return () => window.removeEventListener("mousedown", outside);
  }, [onClose, sheet]);
  const pick = (run: () => void) => () => { onClose(); run(); };
  const item = (key: string, icon: ReactNode, label: string, run: () => void, extra: { danger?: boolean; disabled?: boolean } = {}) => (
    <button key={key} type="button" role="menuitem" data-panel-action={key} aria-disabled={extra.disabled || undefined} tabIndex={-1}
      onClick={extra.disabled ? undefined : pick(run)}
      className={cn(MENU_ROW, "min-h-7", extra.danger && "text-danger", extra.disabled && "cursor-not-allowed opacity-50")}>{icon}{label}</button>
  );
  const label = t("task.actions", { title: row.title });
  const items = (
    <>
      {item("rename", <Pencil size={16} aria-hidden="true" />, t("task.renameAria"), onRename)}
      {item("pin", row.pinned ? <PinOff size={16} aria-hidden="true" /> : <Pin size={16} aria-hidden="true" />, t(row.pinned ? "sidebar.bot.unpin" : "sidebar.bot.pin"), () => ops.pin(row.threadId, row.title, !row.pinned))}
      {row.unread
        ? item("read", <CheckCheck size={16} aria-hidden="true" />, t("sidebar.bot.simple.markRead"), () => ops.markRead(row.threadId))
        : item("unread", <Mail size={16} aria-hidden="true" />, t("sidebar.bot.simple.markUnread"), () => ops.markUnread(row.threadId))}
      {track && item("track", track.tracked ? <FlagOff size={16} aria-hidden="true" /> : <Flag size={16} aria-hidden="true" />, t(track.tracked ? "tracking.untrack" : "tracking.track"), () => void track.toggle())}
      {ops.snooze && onSnooze && (snoozed
        ? item("unsnooze", <BellOff size={16} aria-hidden="true" />, t("task.stopSnoozing"), () => ops.snooze!(row.threadId, false))
        : item("snooze", <Clock size={16} aria-hidden="true" />, t("panel.action.snoozeTomorrow"), onSnooze, { disabled: running }))}
      {archived
        ? item("unarchive", <ArchiveRestore size={16} aria-hidden="true" />, t("task.unarchive"), () => ops.archive(row.threadId, false))
        : item("archive", <Archive size={16} aria-hidden="true" />, t("task.archive"), onArchive, { disabled: running })}
      {ops.move && folders && folders.length > 0 && <>
        <div role="separator" className={MENU_SEPARATOR} />
        <div role="group" aria-label={t("folder.move")}>
          <div aria-hidden="true" className={cn(MENU_HEADING, "flex items-center gap-2")}><FolderInput size={14} />{t("folder.move")}</div>
          {[{ id: "", name: t("folder.none"), emoji: undefined as string | undefined }, ...folders].map((folder) => (
            <button key={folder.id || "none"} type="button" role="menuitemradio" tabIndex={-1} data-panel-folder={folder.id || "none"} aria-checked={(folderId ?? "") === folder.id}
              onClick={pick(() => ops.move!(row.threadId, folder.id || null))} className={cn(MENU_ROW, "min-h-7 ps-8")}>
              {folder.emoji ? `${folder.emoji} ` : ""}{folder.name}
            </button>
          ))}
        </div>
      </>}
      <div role="separator" className={MENU_SEPARATOR} />
      {item("delete", <Trash2 size={16} aria-hidden="true" />, t("panel.action.delete"), onDelete, { danger: true, disabled: running })}
    </>
  );
  if (sheet) return <PanelActionSheet title={row.title} label={label} opener={() => threadRow(row.threadId)} onClose={onClose}>{items}</PanelActionSheet>;
  return createPortal(
    <div ref={ref} role="menu" aria-label={label} data-panel-thread-menu={row.threadId} style={{ left: place.left, top: place.top, width: WIDTH }}
      className={cn("fixed z-50 max-h-[calc(100vh-16px)] overflow-y-auto", MENU_SHEET)}
      onKeyDown={(event) => {
        if (event.key === "Escape" || event.key === "Tab") { event.preventDefault(); event.stopPropagation(); onClose(); return; }
        if (moveFocus(event)) event.preventDefault();
      }}>
      {items}
    </div>,
    document.body,
  );
}

/** Rename in a dialog: Enter saves, Esc cancels, a blank name keeps it open and says why. */
export function PanelRenameDialog({ title, onSave, onClose }: { title: string; onSave: (title: string) => void; onClose: () => void }) {
  const [draft, setDraft] = useState(title);
  const [blank, setBlank] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const opener = useRef<Element | null>(null);
  const heading = useId();
  const error = useId();
  useEffect(() => {
    opener.current = document.activeElement;
    input.current?.focus();
    input.current?.select();
    return () => { if (opener.current instanceof HTMLElement && opener.current.isConnected) opener.current.focus(); };
  }, []);
  const save = () => {
    const next = draft.trim();
    if (!next) { setBlank(true); input.current?.focus(); return; }
    if (next !== title) onSave(next);
    onClose();
  };
  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/55 p-6" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <form role="dialog" aria-modal="true" aria-labelledby={heading} data-panel-rename-dialog="" data-look="dialog"
        onSubmit={(event) => { event.preventDefault(); save(); }}
        onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); } }}
        className="w-full max-w-[400px] rounded-2xl border border-hairline/50 bg-panel p-5 shadow-2xl">
        <h2 id={heading} className="text-[0.9375rem] font-semibold text-ink">{t("task.renameAria")}</h2>
        <input ref={input} value={draft} maxLength={80} dir="auto" aria-label={t("panel.rename.label")} aria-invalid={blank || undefined} aria-describedby={blank ? error : undefined}
          onChange={(event) => { setDraft(event.target.value); if (blank && event.target.value.trim()) setBlank(false); }}
          className="mt-3 h-9 w-full rounded-lg border border-hairline/60 bg-inset px-2.5 text-[0.875rem] text-ink outline-none focus-visible:outline-2 focus-visible:outline-focus aria-[invalid]:border-danger" />
        {blank && <p id={error} role="alert" className="mt-1.5 text-[0.8125rem] text-danger">{t("panel.rename.empty")}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="h-8 rounded-lg px-3 text-[0.8125rem] text-ink-secondary hover:bg-raised hover:text-ink">{t("common.cancel")}</button>
          <button type="submit" className="h-8 rounded-lg bg-accent px-3 text-[0.8125rem] font-medium text-white hover:brightness-110">{t("common.save")}</button>
        </div>
      </form>
    </div>,
    document.body,
  );
}

/** Delete always asks, and offers Archive instead: archive can be undone, delete only from the Trash. */
export function PanelDeleteDialog({ title, canArchive, onArchive, onDelete, onClose }: { title: string; canArchive: boolean; onArchive: () => void; onDelete: () => void; onClose: () => void }) {
  return <ConfirmDialog open title={t("task.deleteConfirm")} body={t("task.deleteBody", { title })} confirmLabel={t("panel.action.delete")}
    alternative={canArchive ? { label: t("panel.action.archiveInstead"), onClick: () => { onClose(); onArchive(); } } : undefined}
    onCancel={onClose} onConfirm={() => { onClose(); onDelete(); }} />;
}

import type { Dispatch } from "react";

import { t } from "@/lib/i18n";
import { dismissToast, showToast } from "@/lib/power";
import type { SelectableRow } from "@/lib/bulk-select";
import type { PanelThread } from "@/lib/panel-threads";
import { api, type Action, type Bot, type BotAnnouncement, type Group } from "@/state/store";
import { threadRowActions, tomorrowNineAm } from "@/components/SidebarThreadRow";

export type PanelSort = "recent" | "unread" | "title";
export const PANEL_SORTS: readonly PanelSort[] = ["recent", "unread", "title"];

/** Orders rows inside each section; `rows` come newest first. */
export function sortPanelRows<T extends Pick<PanelThread, "title" | "unread" | "at">>(rows: readonly T[], sort: PanelSort): T[] {
  if (sort === "recent") return [...rows];
  if (sort === "unread") return [...rows].sort((a, b) => Number(b.unread) - Number(a.unread) || b.at - a.at);
  return [...rows].sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true }) || b.at - a.at);
}

/** What `useBulkSelect` and `BulkSelectBar` read from a pane 2 row. */
export const selectableRow = (row: PanelThread): SelectableRow => ({
  threadId: row.threadId,
  busy: row.status === "running",
  pinned: row.pinned,
  archivedAt: row.section === "archived" ? row.at : undefined,
  updatedAt: row.at,
});

export interface PanelThreadOps {
  rename: (threadId: string, title: string) => void;
  pin: (threadId: string, title: string, pinned: boolean) => void;
  archive: (threadId: string, archived: boolean) => void;
  markRead: (threadId: string) => void;
  markUnread: (threadId: string) => void;
  delete: (threadId: string) => void;
  /** Bots and group chats. */
  snooze?: (threadId: string, snoozed: boolean) => void;
  /** Bots only (group chats have no folders), and only with folders. */
  move?: (threadId: string, folderId: string | null) => void;
}

/** Pane 2's thread actions: a bot's are `threadRowActions`, a room's the same room actions its sidebar list sends. */
export function panelThreadOps(owner: Bot | Group, dispatch: Dispatch<Action>): PanelThreadOps {
  if ("memberIds" in owner) {
    const groupId = owner.id;
    return {
      rename: (threadId, title) => dispatch({ type: "renameGroupTask", groupId, threadId, title }),
      pin: (threadId, title, pinned) => dispatch({ type: "pinGroupTask", groupId, threadId, pinned, title }),
      archive: (threadId, archived) => dispatch({ type: "archiveGroupTask", groupId, threadId, archivedAt: archived ? Date.now() : null }),
      markRead: (threadId) => void api<{ group?: Partial<Group> & { id: string } }>(`/api/groups/${groupId}/read`, { method: "POST", body: JSON.stringify({ threadId }) })
        .then((answer) => { if (answer.group) dispatch({ type: "groupPatched", group: answer.group }); }).catch(() => {}),
      markUnread: (threadId) => void api<{ group?: Partial<Group> & { id: string } }>(`/api/groups/${groupId}/read`, { method: "POST", body: JSON.stringify({ threadId, unread: true }) })
        .then((answer) => { if (answer.group) dispatch({ type: "groupPatched", group: answer.group }); }).catch(() => {}),
      snooze: (threadId, snoozed) => dispatch({ type: "snoozeGroupTask", groupId, threadId, snoozedUntil: snoozed ? tomorrowNineAm() : null }),
      delete: (threadId) => dispatch({ type: "deleteGroupTask", groupId, threadId }),
    };
  }
  const botId = owner.id;
  const row = threadRowActions(botId, dispatch);
  return {
    rename: (threadId, title) => row.onRename({ threadId }, title),
    pin: (threadId, _title, pinned) => row.onPin({ threadId }, pinned),
    archive: (threadId, archived) => row.onArchive({ threadId }, archived ? Date.now() : null),
    markRead: (threadId) => void api<{ bot?: BotAnnouncement }>(`/api/bots/${botId}/read`, { method: "POST", body: JSON.stringify({ threadId }) })
      .then((answer) => { if (answer.bot) dispatch({ type: "botPatched", bot: answer.bot }); }).catch(() => {}),
    markUnread: (threadId) => void api<{ bot?: BotAnnouncement }>(`/api/bots/${botId}/read`, { method: "POST", body: JSON.stringify({ threadId, unread: true }) })
      .then((answer) => { if (answer.bot) dispatch({ type: "botPatched", bot: answer.bot }); }).catch(() => {}),
    delete: (threadId) => row.onDelete({ threadId }),
    snooze: (threadId, snoozed) => row.onSnooze({ threadId }, snoozed ? tomorrowNineAm() : null),
    move: owner.projects?.length ? (threadId, folderId) => row.onMove({ threadId }, folderId) : undefined,
  };
}

const UNDO_MS = 8000;
let pendingUndo: { toast: number; run: () => void; onKey: (event: KeyboardEvent) => void; timer: ReturnType<typeof setTimeout> } | null = null;

const typingIn = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

function dropUndo(): void {
  if (!pendingUndo) return;
  document.removeEventListener("keydown", pendingUndo.onKey);
  clearTimeout(pendingUndo.timer);
  pendingUndo = null;
}

/** The Undo bar: says what happened, and Undo or Ctrl/Cmd+Z (outside a text box) puts it back while the bar shows. */
export function offerPanelUndo(text: string, undo: () => void): void {
  dropUndo();
  const run = () => {
    if (!pendingUndo || pendingUndo.run !== run) return;
    const shown = pendingUndo.toast;
    dropUndo();
    dismissToast(shown);
    undo();
    showToast(t("panel.undo.done"));
  };
  const onKey = (event: KeyboardEvent) => {
    if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "z" || typingIn(event.target)) return;
    event.preventDefault();
    run();
  };
  const toast = showToast(text, { ttl: UNDO_MS, actions: [{ label: t("common.undo"), run }] });
  document.addEventListener("keydown", onKey);
  pendingUndo = { toast, run, onKey, timer: setTimeout(dropUndo, UNDO_MS) };
}

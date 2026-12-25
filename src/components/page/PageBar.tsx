import { Check, ChevronDown, FileText, Maximize2, MessageSquare, PencilLine, Presentation, Redo2, Table2, Trash2, Undo2, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import type { ShareState } from "../../../shared/shared-copy";
import { closeDocument, openDocument } from "@/lib/document-open";
import { t } from "@/lib/i18n";
import { relativeTime } from "@/lib/memory";
import { usePageLayout } from "@/lib/page-layout";
import { closeSheet, openSheet } from "@/lib/sheet-open";
import { closeWhiteboard, openWhiteboard } from "@/lib/whiteboard-open";
import { api } from "@/state/api";
import { listDocuments } from "@/state/documents";
import { listSheets } from "@/state/sheets";
import { listWhiteboards } from "@/state/whiteboard-boards";
import { ConfirmDialog } from "../ConfirmDialog";
import { useCaptionChrome } from "../DesktopCapabilities";
import { SidebarPopoverMenu, type SidebarMenuItem } from "../SidebarPopoverMenu";

export type PageKind = "document" | "sheet" | "whiteboard";

const KINDS = {
  document: { Icon: FileText, list: listDocuments, open: openDocument, close: closeDocument, path: "documents" },
  sheet: { Icon: Table2, list: listSheets, open: openSheet, close: closeSheet, path: "sheets" },
  whiteboard: { Icon: Presentation, list: listWhiteboards, open: (threadId: string, boardId: string) => openWhiteboard(threadId, { boardId }), close: closeWhiteboard, path: "whiteboards" },
} as const;

interface Listed { kind: PageKind; id: string; title: string; updatedAt: number }

/** Every document, sheet and whiteboard of a chat, the one changed last first. A kind that can't be read is left out. */
async function pagesOf(threadId: string): Promise<Listed[]> {
  const lists = await Promise.all((Object.keys(KINDS) as PageKind[]).map(async (kind) => {
    const pages = await KINDS[kind].list(threadId).catch(() => []);
    return pages.map(({ id, title, updatedAt }) => ({ kind, id, title, updatedAt }));
  }));
  return lists.flat().sort((a, b) => b.updatedAt - a.updatedAt);
}

function openListed(threadId: string, from: { kind: PageKind; id: string }, to: Listed): void {
  if (to.kind === from.kind && to.id === from.id) return;
  if (to.kind !== from.kind) KINDS[from.kind].close(threadId, from.id);
  KINDS[to.kind].open(threadId, to.id);
}

export interface PageHistory { undo(): void; redo(): void; canUndo: boolean; canRedo: boolean }

/** The one bar on top of every page beside the chat: its name, with the chat's other pages behind it, whether it is
 * saved, undo and redo, the page's own buttons (`children`), the whole window, and close. */
export function PageBar({ threadId, kind, id, title, maxTitle, seq = 0, onRename, onDeleted, saving, failed = false, history, onClose, children }: {
  threadId: string;
  kind: PageKind;
  id: string;
  title: string;
  maxTitle?: number;
  /** The page's change number now. */
  seq?: number;
  /** Absent: this person can't rename or delete the page. `base` is the change number when the field opened, so a name
   * that someone else gave the page meanwhile is not replaced unseen. */
  onRename?: (title: string, base: number) => void;
  onDeleted?: () => void;
  /** true while a change is on its way, false once all are saved; absent before the page is open. */
  saving?: boolean;
  /** true while the page says that a change was not saved. */
  failed?: boolean;
  history?: PageHistory;
  onClose: () => void;
  children?: ReactNode;
}) {
  const { beside, full, setFull } = usePageLayout();
  const { dragProps } = useCaptionChrome();
  const [pages, setPages] = useState<readonly Listed[]>([]);
  const [draft, setDraft] = useState<{ text: string; from: string; base: number } | null>(null);
  const [asking, setAsking] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const [shared, setShared] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const saved = useSaved(saving, failed);
  const { Icon } = KINDS[kind];
  const renaming = draft !== null;
  useEffect(() => { if (renaming) field.current?.select(); }, [renaming]);

  const finish = () => {
    const next = draft?.text.trim();
    setDraft(null);
    if (draft && next && next !== draft.from) onRename?.(next, draft.base);
  };
  const askDelete = () => {
    setDeleteFailed(false);
    setShared(false);
    setAsking(true);
    // Deleting the original takes no link down, so the person is told when a copy of it is online.
    if (kind !== "whiteboard") api<ShareState>(`/api/${KINDS[kind].path}/${encodeURIComponent(id)}/share`).then((state) => setShared(Boolean(state.copy)), () => undefined);
  };
  const remove = () => {
    setDeleting(true);
    setDeleteFailed(false);
    api(`/api/${KINDS[kind].path}/${encodeURIComponent(id)}`, { method: "DELETE" })
      .then(() => { setAsking(false); (onDeleted ?? onClose)(); }, () => setDeleteFailed(true)).finally(() => setDeleting(false));
  };
  const items: SidebarMenuItem[] = [
    ...(pages.length ? pages : [{ kind, id, title, updatedAt: 0 }]).map((page, index): SidebarMenuItem => {
      const Mark = KINDS[page.kind].Icon;
      const here = page.kind === kind && page.id === id;
      return {
        key: `${page.kind}:${page.id}`, label: here ? title : page.title, icon: <Mark size={16} />, checked: here,
        subtitle: page.updatedAt ? t("page.changed", { time: relativeTime(page.updatedAt) }) : t(`${page.kind}.title`),
        ...(index === 0 ? { heading: t("page.inThisChat") } : {}), ...(here ? { trailing: <Check size={16} className="text-accent" aria-hidden /> } : {}),
        onSelect: () => openListed(threadId, { kind, id }, page),
      };
    }),
    ...(onRename ? [{ key: "rename", label: t("page.rename"), icon: <PencilLine size={16} />, separatorBefore: true, onSelect: () => setDraft({ text: title, from: title, base: seq }) }] : []),
    ...(onRename ? [{ key: "delete", label: t("page.delete"), icon: <Trash2 size={16} />, danger: true, onSelect: askDelete }] : []),
  ];

  return (
    <div {...dragProps} data-page-bar={kind} className="@container/pagebar border-b border-hairline/40">
      <div className="flex min-h-[52px] items-center gap-1 px-3 py-2">
        {renaming
          ? <input ref={field} value={draft.text} dir="auto" {...(maxTitle ? { maxLength: maxTitle } : {})} aria-label={t("page.name")} onChange={(event) => setDraft({ ...draft, text: event.target.value })} onBlur={finish}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Enter") event.currentTarget.blur();
                if (event.key === "Escape") { event.stopPropagation(); setDraft(null); }
              }}
              className="min-w-0 flex-1 rounded-lg bg-inset px-2 py-1 text-[15px] font-semibold text-ink outline-none" />
          : (
            <div data-ui="page.menu" className="flex min-w-0 items-center gap-2 *:min-w-0">
              <SidebarPopoverMenu items={items} ariaLabel={t("page.menu")} triggerLabel={t("page.menuFor", { title })} triggerTitle={title} triggerClassName="min-w-0 max-w-full rounded-lg"
                onOpenChange={(open) => { if (open) void pagesOf(threadId).then(setPages); }}
                renderTrigger={({ open }) => (
                  <span className={`flex min-h-8 min-w-0 items-center gap-2 rounded-lg px-2 text-ink hover:bg-ink/[0.06] ${open ? "bg-ink/[0.06]" : ""}`}>
                    <Icon size={16} aria-hidden className="shrink-0" />
                    <span className="min-w-0 truncate text-[15px] font-semibold"><bdi dir="auto">{title}</bdi></span>
                    <ChevronDown size={14} aria-hidden className="shrink-0 text-ink-secondary" />
                  </span>
                )} />
              <span role="status" aria-live="polite" className="shrink-0 text-[12px] text-ink-secondary">{saving ? t("page.saving") : saved ? t("page.saved") : ""}</span>
            </div>
          )}
        <span className="flex-1" />
        {history && (
          <div className="flex items-center">
            <button type="button" aria-label={t("page.undo")} title={t("page.undo")} disabled={!history.canUndo} onClick={history.undo} className="ui-icon-button"><Undo2 size={16} aria-hidden /></button>
            <button type="button" aria-label={t("page.redo")} title={t("page.redo")} disabled={!history.canRedo} onClick={history.redo} className="ui-icon-button"><Redo2 size={16} aria-hidden /></button>
          </div>
        )}
        {children}
        {beside && (
          <button type="button" aria-pressed={full} aria-label={t(full ? "page.showChat" : "page.full")} title={t(full ? "page.showChat" : "page.full")} onClick={() => setFull(!full)} data-ui="page.full" className="ui-icon-button">
            {full ? <MessageSquare size={16} aria-hidden /> : <Maximize2 size={16} aria-hidden />}
          </button>
        )}
        <button type="button" aria-label={t("page.close")} title={t("page.close")} onClick={onClose} className="ui-icon-button"><X size={16} aria-hidden /></button>
      </div>
      <ConfirmDialog open={asking} title={t("page.deleteTitle", { title })} body={deleteFailed ? t("page.deleteFailed") : <>{t("page.deleteBody")}{shared && <p className="mt-1.5">{t("page.deleteShared")}</p>}</>} confirmLabel={t("common.delete")} pending={deleting}
        onCancel={() => setAsking(false)} onConfirm={remove} />
    </div>
  );
}

/** "Saved" shows only once the last change was saved, never on a page the person just opened. */
function useSaved(saving: boolean | undefined, failed: boolean): boolean {
  const [saved, setSaved] = useState(false);
  const sent = useRef(false);
  useEffect(() => {
    if (saving) sent.current = true;
    else if (failed) sent.current = false;
    setSaved(!saving && sent.current);
  }, [saving, failed]);
  return saved;
}

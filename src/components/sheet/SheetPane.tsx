import { Download, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { SHEET_LIMITS } from "../../../shared/sheet";
import { t } from "@/lib/i18n";
import { closePage, describePage, onPageOpened, openPage, openPageFor } from "@/lib/open-page";
import { useSheet } from "@/state/sheets";
import { InlineMenu } from "../document/InlineMenu";
import { PageBar } from "../page/PageBar";
import { PageChangeBar } from "../page/PageChangeBar";
import { ShareCopy } from "../page/ShareCopy";
import { usePageChanges } from "../page/use-page-changes";
import { SheetBody, type SheetHandle } from "./SheetBody";
import { useSheetEditor } from "./use-sheet-editor";

/** A sheet open beside the chat: its title, its cells to read or edit, and downloads as .xlsx or .csv. */
export function SheetPane({ threadId, sheetId, canWrite, onClose }: { threadId: string; sheetId: string; canWrite: boolean; onClose: () => void }) {
  const { view, replace, reload } = useSheet(sheetId);
  const sheet = view.status === "ready" ? view.sheet : null;
  const editor = useSheetEditor(sheet, replace);

  // A sheet always has a cell in focus. It counts as picked once the person moves from where the tab opened.
  const [picked, setPicked] = useState<{ tab: string; range: string } | null>(null);
  const seen = useRef<{ tab: string; range: string } | null>(null);
  const pick = ({ tab, range }: { tab: string; range: string }) => {
    const [from, to] = range.split(":");
    const next = { tab, range: to && to !== from ? range : from! };
    const moved = seen.current?.tab === tab && seen.current.range !== next.range;
    if (seen.current?.tab !== tab) setPicked(null);
    seen.current = next;
    if (moved) setPicked(next);
  };
  useEffect(() => {
    if (sheet) openPage(threadId, { sheet: { sheetId, seq: sheet.seq, ...(picked ? { selected: picked } : {}) } });
  }, [threadId, sheetId, sheet?.seq, picked]);
  const shownTitle = sheet?.title;
  const selection = picked ? t(picked.range.includes(":") ? "page.chip.cells" : "page.chip.cell", { range: picked.range }) : undefined;
  useEffect(() => {
    if (shownTitle !== undefined) describePage(threadId, { kind: "sheet", title: shownTitle, ...(selection ? { selection } : {}) });
  }, [threadId, sheetId, shownTitle, selection]);
  useEffect(() => () => closePage(threadId, sheetId), [threadId, sheetId]);
  useEffect(() => onPageOpened(() => {
    if (openPageFor(threadId)?.sheet?.sheetId !== sheetId) onClose();
  }), [threadId, sheetId, onClose]);

  const [filtered, setFiltered] = useState(false);
  const cells = useRef<SheetHandle>(null);
  const changes = usePageChanges(threadId, "sheet", sheetId, sheet?.seq);
  const title = sheet?.title ?? t("sheet.title");
  const rename = (next: string, base: number) => void editor.send([], { title: next, base });
  const base = `/api/sheets/${encodeURIComponent(sheetId)}`;
  const download = (href: string) => {
    const link = document.createElement("a");
    link.href = href;
    link.download = "";
    link.click();
  };

  return (
    <div role="region" aria-label={title} data-page-pane={sheetId} data-sheet-pane
      className="absolute inset-0 flex flex-col bg-panel">
      <PageBar threadId={threadId} kind="sheet" id={sheetId} title={title} maxTitle={SHEET_LIMITS.title} onClose={onClose}
        {...(sheet ? { saving: editor.saving, failed: editor.note !== null, seq: sheet.seq } : {})} {...(canWrite && sheet ? { onRename: rename } : {})}>
        {sheet && canWrite && <ShareCopy origin={{ kind: "sheet", id: sheetId }} title={title} seq={sheet.seq} filtered={filtered} />}
        {sheet && (
          <InlineMenu label={t("sheet.download")} align="end"
            trigger={<span className="ui-button ui-button-sm"><Download size={16} aria-hidden /><span className="hidden @min-[34rem]/pagebar:inline">{t("sheet.download")}</span></span>}
            items={[
              { key: "xlsx", label: t("sheet.downloadXlsx"), onSelect: () => download(`${base}/xlsx`) },
              ...sheet.tabs.map((tab, index) => ({ key: `csv:${tab.id}`, label: t("sheet.downloadCsv", { tab: tab.name }), separatorBefore: index === 0, onSelect: () => download(`${base}/csv?tab=${encodeURIComponent(tab.id)}`) })),
            ]} />
        )}
      </PageBar>
      {editor.note && (
        <div role="status" data-sheet-note className="flex items-center gap-2 border-b border-hairline/40 bg-raised px-4 py-1.5 text-[13px] leading-[18px] text-ink">
          <span className="flex-1">{t(`sheet.note.${editor.note}`)}</span>
          <button type="button" aria-label={t("sheet.dismiss")} onClick={editor.clearNote} className="ui-icon-button"><X size={16} aria-hidden /></button>
        </div>
      )}
      {view.status === "loading" && <div className="flex flex-1 items-center justify-center text-[13px] text-ink-secondary">{t("sheet.loading")}</div>}
      {view.status === "failed" && (
        <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-[13px] text-ink-secondary">
          <p>{t("sheet.failed")}</p>
          <button type="button" onClick={reload} className="ui-button ui-button-sm">{t("sheet.retry")}</button>
        </div>
      )}
      {view.status === "gone" && <div role="status" className="flex flex-1 items-center justify-center px-6 text-center text-[13px] text-ink-secondary">{t("sheet.gone")}</div>}
      {sheet && <SheetBody ref={cells} sheet={sheet} editor={editor} canWrite={canWrite} since={changes.since} onSelection={pick} onFilter={setFiltered} />}
      {sheet && <PageChangeBar changes={changes} onStep={(by) => cells.current?.stepChange(by)} canUndo={canWrite} className="bottom-14" />}
    </div>
  );
}

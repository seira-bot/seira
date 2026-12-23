import { Download, X } from "lucide-react";
import { useEffect, useState } from "react";

import { SHEET_LIMITS } from "../../../shared/sheet";
import { t } from "@/lib/i18n";
import { closePage, onPageOpened, openPage, openPageFor } from "@/lib/open-page";
import { useSheet } from "@/state/sheets";
import { InlineMenu } from "../document/InlineMenu";
import { SheetBody } from "./SheetBody";
import { useSheetEditor } from "./use-sheet-editor";

/** A sheet open beside the chat: its title, its cells to read or edit, and downloads as .xlsx or .csv. */
export function SheetPane({ threadId, sheetId, canWrite, onClose }: { threadId: string; sheetId: string; canWrite: boolean; onClose: () => void }) {
  const { view, replace, reload } = useSheet(sheetId);
  const sheet = view.status === "ready" ? view.sheet : null;
  const editor = useSheetEditor(sheet, replace);
  const [title, setTitle] = useState<{ text: string; base: number } | null>(null);

  useEffect(() => {
    if (sheet) openPage(threadId, { sheet: { sheetId, seq: sheet.seq } });
  }, [threadId, sheetId, sheet?.seq]);
  useEffect(() => () => closePage(threadId, sheetId), [threadId, sheetId]);
  useEffect(() => onPageOpened(() => {
    if (openPageFor(threadId)?.sheet?.sheetId !== sheetId) onClose();
  }), [threadId, sheetId, onClose]);

  const shownTitle = title?.text ?? sheet?.title ?? t("sheet.title");
  const rename = () => {
    if (title === null) return;
    const next = title.text.trim();
    setTitle(null);
    if (next && next !== sheet?.title) void editor.send([], { title: next, base: title.base });
  };
  const base = `/api/sheets/${encodeURIComponent(sheetId)}`;
  const download = (href: string) => {
    const link = document.createElement("a");
    link.href = href;
    link.download = "";
    link.click();
  };

  return (
    <div role="region" aria-label={shownTitle} data-page-pane={sheetId} data-sheet-pane
      className="absolute inset-x-0 top-0 bottom-[var(--page-pane-bottom,0px)] z-[1] flex flex-col bg-panel pt-[var(--glass-top,0px)]">
      <div className="flex items-center gap-2 border-b border-hairline/40 px-4 py-2.5">
        {canWrite && sheet
          ? <input value={shownTitle} dir="auto" maxLength={SHEET_LIMITS.title} aria-label={t("sheet.rename")}
              onChange={(event) => { const text = event.target.value; setTitle((was) => ({ text, base: was?.base ?? sheet.seq })); }} onBlur={rename}
              onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); if (event.key === "Escape") { setTitle(null); event.currentTarget.blur(); } }}
              className="min-w-0 flex-1 truncate rounded bg-transparent px-1 text-[15px] font-semibold text-ink outline-none focus:bg-ink/[0.04]" />
          : <div className="min-w-0 flex-1 truncate text-[15px] font-semibold text-ink" title={shownTitle}><bdi dir="auto">{shownTitle}</bdi></div>}
        <span role="status" aria-live="polite" className="shrink-0 text-[12px] text-ink-tertiary">{editor.saving ? t("sheet.saving") : ""}</span>
        {sheet && (
          <InlineMenu label={t("sheet.download")} align="end"
            trigger={<span className="ui-button ui-button-sm"><Download size={16} aria-hidden />{t("sheet.download")}</span>}
            items={[
              { key: "xlsx", label: t("sheet.downloadXlsx"), onSelect: () => download(`${base}/xlsx`) },
              ...sheet.tabs.map((tab, index) => ({ key: `csv:${tab.id}`, label: t("sheet.downloadCsv", { tab: tab.name }), separatorBefore: index === 0, onSelect: () => download(`${base}/csv?tab=${encodeURIComponent(tab.id)}`) })),
            ]} />
        )}
        <button type="button" aria-label={t("sheet.close")} title={t("sheet.close")} onClick={onClose} className="ui-icon-button"><X size={16} aria-hidden /></button>
      </div>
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
      {sheet && <SheetBody sheet={sheet} editor={editor} canWrite={canWrite} />}
    </div>
  );
}

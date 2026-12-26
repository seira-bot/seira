import { Download, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { DOCUMENT_LIMITS } from "../../../shared/document";
import { WHITEBOARD_LIMITS } from "../../../shared/whiteboard";
import { t } from "@/lib/i18n";
import { closePage, describePage, onPageOpened, openPage, openPageFor } from "@/lib/open-page";
import { useDocument } from "@/state/documents";
import { DocumentBody } from "./DocumentBody";
import { exportPdf, pdfWay } from "./document-pdf";
import { GuestEditingLine } from "../page/GuestEditing";
import { PageBar } from "../page/PageBar";
import { PageChangeBar } from "../page/PageChangeBar";
import { ShareCopy } from "../page/ShareCopy";
import { usePageChanges } from "../page/use-page-changes";
import { InlineMenu } from "./InlineMenu";
import { useDocumentEditor } from "./use-document-editor";

/** A document open beside the chat: its title, its blocks to read or edit, and a Word, PDF or Markdown download. */
export function DocumentPane({ threadId, documentId, canWrite, onClose }: { threadId: string; documentId: string; canWrite: boolean; onClose: () => void }) {
  const { view, replace, reload } = useDocument(documentId);
  const doc = view.status === "ready" ? view.doc : null;
  const editor = useDocumentEditor(doc, replace);

  const [picked, setPicked] = useState<string[]>([]);
  useEffect(() => {
    if (doc) openPage(threadId, { document: { documentId, seq: doc.seq, ...(picked.length ? { selected: picked.slice(0, WHITEBOARD_LIMITS.selectedIds) } : {}) } });
  }, [threadId, documentId, doc?.seq, picked]);
  const shownTitle = doc?.title;
  const count = Math.min(picked.length, WHITEBOARD_LIMITS.selectedIds);
  const selection = count === 0 ? undefined : t(count === 1 ? "page.chip.block" : "page.chip.blocks", { count });
  useEffect(() => {
    if (shownTitle !== undefined) describePage(threadId, { kind: "document", title: shownTitle, ...(selection ? { selection } : {}) });
  }, [threadId, documentId, shownTitle, selection]);
  useEffect(() => () => closePage(threadId, documentId), [threadId, documentId]);
  useEffect(() => onPageOpened(() => {
    if (openPageFor(threadId)?.document?.documentId !== documentId) onClose();
  }), [threadId, documentId, onClose]);

  const body = useRef<HTMLDivElement>(null);
  const changes = usePageChanges(threadId, "document", documentId, doc?.seq);
  const title = doc?.title ?? t("document.title");
  const rename = (next: string, base: number) => void editor.rename(next, base);

  const download = (kind: "docx" | "markdown") => {
    const link = document.createElement("a");
    link.href = `/api/documents/${encodeURIComponent(documentId)}/${kind}`;
    link.download = "";
    link.click();
  };
  const [pdf, setPdf] = useState<"making" | "failed" | null>(null), way = pdfWay();
  const savePdf = async () => {
    setPdf("making");
    try {
      // The server makes the page, so what was typed last has to be there first, a new title and a picture on its way too.
      if (!await editor.flush()) throw new Error("not saved");
      await exportPdf(documentId);
      setPdf(null);
    } catch {
      setPdf("failed");
    }
  };

  return (
    <div ref={body} role="region" aria-label={title} data-page-pane={documentId} data-document-pane
      className="absolute inset-0 flex flex-col bg-panel">
      <PageBar threadId={threadId} kind="document" id={documentId} title={title} maxTitle={DOCUMENT_LIMITS.title} onClose={onClose}
        {...(doc ? { saving: editor.saving, failed: editor.note !== null, seq: doc.seq } : {})} {...(canWrite && doc ? { onRename: rename, history: editor } : {})}>
        {doc && canWrite && <ShareCopy origin={{ kind: "document", id: documentId }} title={title} seq={doc.seq} />}
        {doc && (
          <InlineMenu label={t("document.download")} align="end"
            trigger={<span className="ui-button ui-button-sm"><Download size={16} aria-hidden /><span className="hidden @min-[34rem]/pagebar:inline">{t("document.download")}</span></span>}
            items={[
              { key: "docx", label: t("document.downloadDocx"), onSelect: () => download("docx") },
              ...(way ? [{ key: "pdf", label: t(way === "file" ? "document.downloadPdf" : "document.printPdf"), disabled: pdf === "making", onSelect: () => void savePdf() }] : []),
              { key: "markdown", label: t("document.downloadMarkdown"), onSelect: () => download("markdown") },
            ]} />
        )}
      </PageBar>
      {doc && canWrite && <GuestEditingLine documentId={documentId} />}
      {(editor.note || pdf) && (
        <div role="status" data-document-note className="flex items-center gap-2 border-b border-hairline/40 bg-raised px-4 py-1.5 text-[13px] leading-[18px] text-ink">
          <span className="flex-1">{editor.note ? t(`document.note.${editor.note}`) : t(`document.pdf.${pdf!}`)}</span>
          {(editor.note || pdf === "failed") && (
            <button type="button" aria-label={t("document.dismiss")} onClick={() => (editor.note ? editor.clearNote() : setPdf(null))} className="ui-icon-button"><X size={16} aria-hidden /></button>
          )}
        </div>
      )}
      {view.status === "loading" && <div className="flex flex-1 items-center justify-center text-[13px] text-ink-secondary">{t("document.loading")}</div>}
      {view.status === "failed" && (
        <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-[13px] text-ink-secondary">
          <p>{t("document.failed")}</p>
          <button type="button" onClick={reload} className="ui-button ui-button-sm">{t("document.retry")}</button>
        </div>
      )}
      {view.status === "gone" && <div role="status" className="flex flex-1 items-center justify-center px-6 text-center text-[13px] text-ink-secondary">{t("document.gone")}</div>}
      {doc && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <DocumentBody doc={doc} editor={editor} canWrite={canWrite} since={changes.since} onSelection={setPicked} />
        </div>
      )}
      {doc && <PageChangeBar changes={changes} body={body} canUndo={canWrite} />}
    </div>
  );
}

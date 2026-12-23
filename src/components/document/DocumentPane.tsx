import { Download, X } from "lucide-react";
import { useEffect, useState } from "react";

import { DOCUMENT_LIMITS } from "../../../shared/document";
import { t } from "@/lib/i18n";
import { closePage, onPageOpened, openPage, openPageFor } from "@/lib/open-page";
import { useDocument } from "@/state/documents";
import { DocumentBody } from "./DocumentBody";
import { InlineMenu } from "./InlineMenu";
import { useDocumentEditor } from "./use-document-editor";

/** A document open beside the chat: its title, its blocks to read or edit, and a Word or Markdown download. */
export function DocumentPane({ threadId, documentId, canWrite, onClose }: { threadId: string; documentId: string; canWrite: boolean; onClose: () => void }) {
  const { view, replace, reload } = useDocument(documentId);
  const doc = view.status === "ready" ? view.doc : null;
  const editor = useDocumentEditor(doc, replace);
  const [title, setTitle] = useState<{ text: string; base: number } | null>(null);

  useEffect(() => {
    if (doc) openPage(threadId, { document: { documentId, seq: doc.seq } });
  }, [threadId, documentId, doc?.seq]);
  useEffect(() => () => closePage(threadId, documentId), [threadId, documentId]);
  useEffect(() => onPageOpened(() => {
    if (openPageFor(threadId)?.document?.documentId !== documentId) onClose();
  }), [threadId, documentId, onClose]);

  const shownTitle = title?.text ?? doc?.title ?? t("document.title");
  const rename = () => {
    if (title === null) return;
    const next = title.text.trim();
    setTitle(null);
    if (next && next !== doc?.title) void editor.rename(next, title.base);
  };

  const download = (kind: "docx" | "markdown") => {
    const link = document.createElement("a");
    link.href = `/api/documents/${encodeURIComponent(documentId)}/${kind}`;
    link.download = "";
    link.click();
  };

  return (
    <div role="region" aria-label={shownTitle} data-page-pane={documentId} data-document-pane
      className="absolute inset-x-0 top-0 bottom-[var(--page-pane-bottom,0px)] z-[1] flex flex-col bg-panel pt-[var(--glass-top,0px)]">
      <div className="flex items-center gap-2 border-b border-hairline/40 px-4 py-2.5">
        {canWrite && doc
          ? <input value={shownTitle} dir="auto" maxLength={DOCUMENT_LIMITS.title} aria-label={t("document.rename")}
              onChange={(event) => { const text = event.target.value; setTitle((was) => ({ text, base: was?.base ?? doc.seq })); }} onBlur={rename}
              onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); if (event.key === "Escape") { setTitle(null); event.currentTarget.blur(); } }}
              className="min-w-0 flex-1 truncate rounded bg-transparent px-1 text-[15px] font-semibold text-ink outline-none focus:bg-ink/[0.04]" />
          : <div className="min-w-0 flex-1 truncate text-[15px] font-semibold text-ink" title={shownTitle}><bdi dir="auto">{shownTitle}</bdi></div>}
        <span role="status" aria-live="polite" className="shrink-0 text-[12px] text-ink-tertiary">{editor.saving ? t("document.saving") : ""}</span>
        {doc && (
          <InlineMenu label={t("document.download")} align="end"
            trigger={<span className="ui-button ui-button-sm"><Download size={16} aria-hidden />{t("document.download")}</span>}
            items={[
              { key: "docx", label: t("document.downloadDocx"), onSelect: () => download("docx") },
              { key: "markdown", label: t("document.downloadMarkdown"), onSelect: () => download("markdown") },
            ]} />
        )}
        <button type="button" aria-label={t("document.close")} title={t("document.close")} onClick={onClose} className="ui-icon-button"><X size={16} aria-hidden /></button>
      </div>
      {editor.note && (
        <div role="status" data-document-note className="flex items-center gap-2 border-b border-hairline/40 bg-raised px-4 py-1.5 text-[13px] leading-[18px] text-ink">
          <span className="flex-1">{t(`document.note.${editor.note}`)}</span>
          <button type="button" aria-label={t("document.dismiss")} onClick={editor.clearNote} className="ui-icon-button"><X size={16} aria-hidden /></button>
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
          <DocumentBody doc={doc} editor={editor} canWrite={canWrite} />
        </div>
      )}
    </div>
  );
}

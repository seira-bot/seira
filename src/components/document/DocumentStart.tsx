import { ClipboardList, ChartColumn, FileUp, Target } from "lucide-react";
import { useRef, useState } from "react";

import type { DocumentImportDropped, DocumentState } from "../../../shared/document";
import { t } from "@/lib/i18n";
import { showToast } from "@/lib/power";
import { ApiError } from "@/state/api";
import { deleteUntouchedDocument, importDocument } from "@/state/documents";
import { PageStart } from "../page/PageStart";
import { usePageAsk } from "../page/use-page-ask";

const CARDS = { brief: Target, notes: ClipboardList, report: ChartColumn } as const;
type Card = keyof typeof CARDS;

const REFUSED: Record<string, "notWord" | "oldFormat" | "password" | "macros" | "damaged" | "tooBig" | "busy"> = {
  docx_not_word: "notWord", docx_type: "notWord", docx_old_format: "oldFormat", docx_password: "password", docx_macros: "macros", docx_damaged: "damaged",
  docx_upload_too_big: "tooBig", docx_too_big: "tooBig", document_too_big: "tooBig", docx_busy: "busy",
};

/** What the new document does not have from the Word file, in words, or null when it has everything. */
export function leftOut(dropped: DocumentImportDropped): string | null {
  const parts = [
    dropped.pictures && t("document.import.pictures"), (dropped.textBoxes || dropped.objects) && t("document.import.boxes"), dropped.equations && t("document.import.equations"),
    (dropped.notes || dropped.comments) && t("document.import.notes"), (dropped.deletedText || dropped.hiddenText) && t("document.import.hidden"),
    (dropped.tableGrids || dropped.links) && t("document.import.layout"),
  ].filter((part): part is string => typeof part === "string");
  return parts.length ? t("document.import.leftOut", { parts: parts.join(", ") }) : null;
}

/** What an empty document shows first: ask the bot for a draft, open a Word file, or begin alone. */
export function DocumentStart({ doc, onBlank }: { doc: DocumentState; onBlank(): void }) {
  const ask = usePageAsk(doc.threadId, doc.title);
  const [asked, setAsked] = useState(false);
  const [reading, setReading] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const inUse = useRef(false);
  const send = (text: string) => { inUse.current = true; ask(text); setAsked(true); };
  const begin = () => { inUse.current = true; onBlank(); };
  const open = async (picked: File) => {
    setReading(true);
    try {
      const made = await importDocument(doc.threadId, picked);
      const missing = leftOut(made.dropped);
      if (missing) showToast(missing, { ok: true, ttl: 9_000 });
      // An empty document would stay behind. One that the bot was asked to write in, or the person began, is kept.
      if (!inUse.current) void deleteUntouchedDocument(doc.id).catch(() => undefined);
    } catch (error) {
      const code = error instanceof ApiError ? error.body?.code : undefined;
      showToast(t(`document.import.${(typeof code === "string" && REFUSED[code]) || "failed"}`), { ttl: 9_000 });
      setReading(false);
    }
  };
  return (
    <div data-document-start>
      <PageStart title={t("document.start.title")} body={t(asked ? "document.start.asked" : "document.start.body")} placeholder={t("document.start.placeholder")}
        cards={(Object.keys(CARDS) as Card[]).map((id) => { const Icon = CARDS[id]; return { id, label: t(`document.start.${id}`), body: t(`document.start.${id}.body`), icon: <Icon size={18} /> }; })}
        blankLabel={t("document.start.blank")} onBlank={begin} onAsk={(text) => send(t("document.start.ask", { text }))} onCard={(id) => send(t(`document.start.${id as Card}.ask`))}
        more={<button type="button" disabled={reading} onClick={() => file.current?.click()} className="ui-button ui-button-sm"><FileUp size={16} aria-hidden />{t(reading ? "document.start.reading" : "document.start.word")}</button>} />
      <input ref={file} type="file" accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document" hidden data-document-word-file tabIndex={-1}
        onChange={(event) => { const picked = event.target.files?.[0]; event.target.value = ""; if (picked) void open(picked); }} />
    </div>
  );
}

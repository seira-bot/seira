import { FileText, PanelRight, Undo2 } from "lucide-react";
import { useState } from "react";

import type { DocumentCardData } from "../../../shared/document";
import { openDocument } from "@/lib/document-open";
import { t } from "@/lib/i18n";
import { undoDocumentWrite } from "@/state/documents";
import type { Message } from "@/state/store";

type Outcome = NonNullable<DocumentCardData["undone"]>;

export function documentCountsLine(card: Pick<DocumentCardData, "added" | "changed" | "removed">): string {
  const parts = [
    card.added > 0 ? t("document.card.added", { count: card.added }) : "",
    card.changed > 0 ? t("document.card.changed", { count: card.changed }) : "",
    card.removed > 0 ? t("document.card.removed", { count: card.removed }) : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : t("document.card.new");
}

function undoLine(outcome: Outcome): string {
  return outcome.skipped > 0
    ? t("document.card.undoneSome", { restored: outcome.restored, skipped: outcome.skipped })
    : t("document.card.undone", { restored: outcome.restored });
}

/** A bot's change to a document, as a line in the chat: its title, what changed, Open and Undo. */
export function DocumentCard({ threadId, message, viewOnly }: { threadId?: string; message: Message; viewOnly?: boolean }) {
  const card = message.documentCard;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  if (!card) return null;
  const undone = outcome ?? card.undone ?? null;
  const { writeId } = card;
  const canUndo = !viewOnly && writeId !== undefined && undone === null && card.added + card.changed + card.removed > 0;

  const undo = () => {
    if (busy || writeId === undefined) return;
    setBusy(true);
    setFailed(false);
    undoDocumentWrite(writeId).then(setOutcome, () => setFailed(true)).finally(() => setBusy(false));
  };

  return (
    <div data-document-card={card.documentId} className="flex justify-start">
      <div className="flex w-full max-w-[420px] flex-col gap-2 rounded-xl border border-hairline/60 bg-panel p-3">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-raised text-ink-secondary"><FileText size={20} aria-hidden /></div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[14px] font-semibold text-ink"><bdi dir="auto">{card.title}</bdi></div>
            <div className="text-[13px] leading-[18px] text-ink-secondary">{documentCountsLine(card)}</div>
          </div>
        </div>
        {undone !== null && <div role="status" className="text-[13px] leading-[18px] text-ink-secondary">{undoLine(undone)}</div>}
        {failed && <div role="alert" className="text-[13px] leading-[18px] text-danger">{t("document.card.undoFailed")}</div>}
        {(threadId || canUndo) && (
          <div className="flex items-center gap-2">
            {threadId && (
              <button type="button" className="ui-button ui-button-sm" onClick={() => openDocument(threadId, card.documentId)}>
                <PanelRight size={16} aria-hidden />{t("document.card.open")}
              </button>
            )}
            {canUndo && (
              <button type="button" className="ui-button ui-button-sm" disabled={busy} onClick={undo}>
                <Undo2 size={16} aria-hidden />{t("document.card.undo")}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

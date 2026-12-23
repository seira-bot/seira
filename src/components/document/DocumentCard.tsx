import { FileText, PanelRight } from "lucide-react";

import type { DocumentCardData } from "../../../shared/document";
import { openDocument } from "@/lib/document-open";
import { t } from "@/lib/i18n";
import type { Message } from "@/state/store";

export function documentCountsLine(card: Pick<DocumentCardData, "added" | "changed" | "removed">): string {
  const parts = [
    card.added > 0 ? t("document.card.added", { count: card.added }) : "",
    card.changed > 0 ? t("document.card.changed", { count: card.changed }) : "",
    card.removed > 0 ? t("document.card.removed", { count: card.removed }) : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : t("document.card.new");
}

/** A bot's change to a document, as a line in the chat: its title, what changed, and Open. A room has no pane to open it in. */
export function DocumentCard({ threadId, message, room }: { threadId?: string; message: Message; room?: boolean }) {
  const card = message.documentCard;
  if (!card) return null;
  return (
    <div data-document-card={card.documentId} className="flex justify-start">
      <div className="flex w-full max-w-[420px] items-center gap-3 rounded-xl border border-hairline/60 bg-panel p-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-raised text-ink-secondary"><FileText size={20} aria-hidden /></div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-semibold text-ink"><bdi dir="auto">{card.title}</bdi></div>
          <div className="text-[13px] leading-[18px] text-ink-secondary">{documentCountsLine(card)}</div>
        </div>
        {threadId && !room && (
          <button type="button" className="ui-button ui-button-sm shrink-0" onClick={() => openDocument(threadId, card.documentId)}>
            <PanelRight size={16} aria-hidden />{t("document.card.open")}
          </button>
        )}
      </div>
    </div>
  );
}

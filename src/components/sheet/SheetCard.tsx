import { PanelRight, Sheet } from "lucide-react";

import type { SheetCardData } from "../../../shared/sheet";
import { t } from "@/lib/i18n";
import { openSheet } from "@/lib/sheet-open";
import type { Message } from "@/state/store";

export function sheetCountsLine(card: Pick<SheetCardData, "cells" | "shape">): string {
  const parts = [
    card.cells > 0 ? t("sheet.card.cells", { count: card.cells }) : "",
    card.shape > 0 ? t("sheet.card.shape", { count: card.shape }) : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : t("sheet.card.new");
}

/** A bot's change to a sheet, as a line in the chat: its title, what changed, and Open. */
export function SheetCard({ threadId, message }: { threadId?: string; message: Message }) {
  const card = message.sheetCard;
  if (!card) return null;
  return (
    <div data-sheet-card={card.sheetId} className="flex justify-start">
      <div className="flex w-full max-w-[420px] items-center gap-3 rounded-xl border border-hairline/60 bg-panel p-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-raised text-ink-secondary"><Sheet size={20} aria-hidden /></div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-semibold text-ink"><bdi dir="auto">{card.title}</bdi></div>
          <div className="text-[13px] leading-[18px] text-ink-secondary">{sheetCountsLine(card)}</div>
        </div>
        {threadId && (
          <button type="button" className="ui-button ui-button-sm shrink-0" onClick={() => openSheet(threadId, card.sheetId)}>
            <PanelRight size={16} aria-hidden />{t("sheet.card.open")}
          </button>
        )}
      </div>
    </div>
  );
}

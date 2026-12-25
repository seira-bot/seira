import { PanelRight, Sheet, Undo2 } from "lucide-react";
import { useState } from "react";

import type { SheetCardData } from "../../../shared/sheet";
import { t } from "@/lib/i18n";
import { openSheet } from "@/lib/sheet-open";
import { undoSheetWrite } from "@/state/sheets";
import type { Message } from "@/state/store";

type Outcome = NonNullable<SheetCardData["undone"]>;

export function sheetCountsLine(card: Pick<SheetCardData, "cells" | "shape">): string {
  const parts = [
    card.cells > 0 ? t(card.cells === 1 ? "sheet.card.cellsOne" : "sheet.card.cells", { count: card.cells }) : "",
    card.shape > 0 ? t(card.shape === 1 ? "sheet.card.shapeOne" : "sheet.card.shape", { count: card.shape }) : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : t("sheet.card.new");
}

export function sheetUndoLine(outcome: Outcome): string {
  if (outcome.skipped === 0) return t("sheet.card.undone");
  return outcome.restored > 0 ? t("sheet.card.undoneSome", { count: outcome.skipped }) : t("sheet.card.undoneNone");
}

/** A bot's change to a sheet, as a line in the chat: its title, what changed, Open and Undo. */
export function SheetCard({ threadId, message, viewOnly }: { threadId?: string; message: Message; viewOnly?: boolean }) {
  const card = message.sheetCard;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  if (!card) return null;
  const undone = card.undone ?? outcome;
  const { writeId } = card;
  const undo = () => {
    if (busy || !writeId) return;
    setBusy(true);
    setFailed(false);
    undoSheetWrite(writeId).then(setOutcome, () => setFailed(true)).finally(() => setBusy(false));
  };
  return (
    <div data-sheet-card={card.sheetId} className="flex justify-start">
      <div className="flex w-full max-w-[420px] flex-wrap items-center gap-3 rounded-xl border border-hairline/60 bg-panel p-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-raised text-ink-secondary"><Sheet size={20} aria-hidden /></div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-semibold text-ink"><bdi dir="auto">{card.title}</bdi></div>
          <div className="text-[13px] leading-[18px] text-ink-secondary">{sheetCountsLine(card)}</div>
          {undone && <div role="status" className="text-[13px] leading-[18px] text-ink-secondary">{sheetUndoLine(undone)}</div>}
          {failed && !undone && <div role="alert" className="text-[13px] leading-[18px] text-danger">{t("sheet.card.undoFailed")}</div>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {writeId && !viewOnly && !undone && (
            <button type="button" className="ui-button ui-button-sm" disabled={busy} onClick={undo}>
              <Undo2 size={16} aria-hidden />{t("sheet.card.undo")}
            </button>
          )}
          {threadId && (
            <button type="button" className="ui-button ui-button-sm" onClick={() => openSheet(threadId, card.sheetId)}>
              <PanelRight size={16} aria-hidden />{t("sheet.card.open")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

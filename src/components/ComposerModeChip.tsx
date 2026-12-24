import { FileText, GraduationCap, Presentation, Sheet, Target, X, type LucideIcon } from "lucide-react";

import { t } from "@/lib/i18n";
import { isMakeKind, MODE_COPY, type ComposerMode, type MakeKind } from "@/lib/composer-modes";
import { createAndOpenDocument } from "@/state/documents";
import { createAndOpenSheet } from "@/state/sheets";
import { useStoreDispatch } from "@/state/store-select";
import { createAndOpenWhiteboard } from "@/state/whiteboard-boards";
import type { LocaleKey } from "@/locales";

export const MODE_ICON: Record<ComposerMode, LucideIcon> = { goal: Target, learn: GraduationCap, document: FileText, sheet: Sheet, whiteboard: Presentation };

const MAKE: Record<MakeKind, { create: (threadId: string) => Promise<unknown>; failed: LocaleKey }> = {
  document: { create: createAndOpenDocument, failed: "botPanel.library.newDocumentFailed" },
  sheet: { create: createAndOpenSheet, failed: "botPanel.library.newSheetFailed" },
  whiteboard: { create: createAndOpenWhiteboard, failed: "whiteboard.createFailed" },
};

/** Opens an empty document, sheet or whiteboard beside the chat, with no message to the bot. */
export function useOpenBlank(threadId: string): (kind: MakeKind) => void {
  const dispatch = useStoreDispatch();
  return (kind) => { MAKE[kind].create(threadId).catch(() => dispatch({ type: "error", message: t(MAKE[kind].failed) })); };
}

/** The mode the next message goes in, with a × that turns it off, and for something to make, a way to an empty one. */
export function ComposerModeChip({ mode, onOff, onBlank, touch = false }: { mode: ComposerMode; onOff: () => void; onBlank?: (kind: MakeKind) => void; touch?: boolean }) {
  const Icon = MODE_ICON[mode];
  const name = t(MODE_COPY[mode].name);
  const off = t("composer.mode.off", { mode: name });
  const height = touch ? "h-11 text-[15px]" : "h-8 text-[13px]";
  return (
    <>
      <button
        type="button"
        data-composer-mode={mode}
        aria-label={off}
        title={off}
        onClick={onOff}
        className={`flex min-w-0 shrink items-center gap-1.5 whitespace-nowrap rounded-full bg-accent/10 ps-2.5 pe-2 font-medium text-accent-text hover:bg-accent/15 ${height}`}
      >
        <Icon size={15} className="shrink-0 @max-[380px]/composer:hidden" aria-hidden="true" />
        <span className="truncate">{name}</span>
        <X size={14} className="shrink-0" aria-hidden="true" />
      </button>
      {onBlank && isMakeKind(mode) && (
        <button type="button" onClick={() => onBlank(mode)} className={`min-w-0 shrink truncate rounded-full px-2.5 font-medium text-ink-secondary @max-[380px]/composer:px-1 hover:bg-ink/[0.06] hover:text-ink ${height}`}>
          {t("composer.mode.blank")}
        </button>
      )}
    </>
  );
}

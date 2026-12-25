import { FileText, Presentation, Table2, X } from "lucide-react";

import { t } from "@/lib/i18n";
import { leavePageOut, usePageChip } from "@/lib/open-page";

const ICONS = { document: FileText, sheet: Table2, whiteboard: Presentation };

/** Above the message box while a page is open: the next message is about it, or about what is selected on it. */
export function OpenPageChip({ threadId }: { threadId: string }) {
  const chip = usePageChip(threadId);
  if (!chip) return null;
  const Icon = ICONS[chip.kind];
  const label = chip.selection ?? chip.title;
  return (
    <div data-open-page-chip className="mb-2 flex">
      <span title={t("page.chip.title", { title: chip.title })} className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-lg bg-inset ps-2.5 pe-1 text-[13px] text-ink">
        <Icon size={14} aria-hidden className="shrink-0 text-ink-secondary" />
        <bdi dir="auto" className="min-w-0 truncate">{label}</bdi>
        <button type="button" onClick={() => leavePageOut(threadId)} aria-label={t("page.chip.remove", { title: chip.title })} title={t("page.chip.remove", { title: chip.title })}
          className="flex size-5 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-ink/[0.08] hover:text-ink"><X size={12} aria-hidden /></button>
      </span>
    </div>
  );
}

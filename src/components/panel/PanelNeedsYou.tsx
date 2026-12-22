import { CircleAlert, CircleX } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { usePanelLayout } from "@/lib/panel-layout";
import type { LocaleKey } from "@/locales";
import { useStoreDispatch } from "@/state/store-select";

export type NeedsYouKind = "question" | "approval" | "failed";

/** The same words and icons as pane 2's Needs you section and its Failed badge. */
const KIND_LABEL: Record<NeedsYouKind, LocaleKey> = {
  question: "panel.needsYou.question",
  approval: "panel.needsYou.approval",
  failed: "panel.status.failed",
};

const QUIET_BUTTON = "ui-button ui-button-md rounded-full border-hairline bg-transparent text-ink-secondary hover:bg-raised hover:text-ink";

/** Puts the caret in the open chat's message box, so the person can answer in their own words. */
export function replyInstead(): void {
  document.querySelector<HTMLTextAreaElement>("main[data-look=chat] [data-look=composer] textarea:not(:disabled)")?.focus();
}

/**
 * Panel's Needs-you card: a question, an approval or a failure that waits on the person, with an amber edge (red for a
 * failure), pane 2's words and its buttons. Outside Panel, or once it is answered, the row draws as it always has.
 */
export function PanelNeedsYou({ kind, active, botId, children }: {
  kind: NeedsYouKind;
  /** Still waiting on the person. */
  active: boolean;
  /** The chat's bot: a failure offers its Run log. */
  botId?: string;
  children: ReactNode;
}) {
  const panel = usePanelLayout();
  const dispatch = useStoreDispatch();
  if (!panel || !active) return <>{children}</>;
  const failed = kind === "failed";
  const Icon = failed ? CircleX : CircleAlert;
  const label = `${t("panel.section.needsYou")} · ${t(KIND_LABEL[kind])}`;
  const runLog = failed && botId !== undefined && window.ogb?.remoteClient?.active !== true;
  // An approval holds the message box until it is answered, so it offers no reply in words.
  const reply = kind !== "approval";
  return (
    <div role="group" aria-label={label} data-needs-you={kind}
      className={cn("flex w-full max-w-[44rem] flex-col gap-2 rounded-xl border border-s-4 border-hairline/40 bg-card px-3.5 py-3 forced-colors:border-[CanvasText]",
        failed ? "border-s-danger" : "border-s-warning")}>
      <div data-needs-you-head="" className={cn("flex items-center gap-1.5 text-[0.75rem] font-semibold", failed ? "text-danger" : "text-warning")}>
        <Icon size={14} aria-hidden="true" className="shrink-0" />
        <span>{label}</span>
      </div>
      <div className="min-w-0 [&_[data-ask-card]]:max-w-none [&_[data-ask-card]]:shadow-none">{children}</div>
      {(runLog || reply) && (
        <div data-needs-you-actions="" className="flex flex-wrap items-center gap-2">
          {runLog && (
            <button type="button" className={QUIET_BUTTON} onClick={() => dispatch({ type: "toggleInspector", open: true })}>
              {t("panel.needsYou.openRunLog")}
            </button>
          )}
          {reply && (
            <button type="button" className={QUIET_BUTTON} onClick={replyInstead}>{t("panel.needsYou.replyInstead")}</button>
          )}
        </div>
      )}
    </div>
  );
}

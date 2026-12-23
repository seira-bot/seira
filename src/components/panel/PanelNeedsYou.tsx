import { CircleAlert, CircleX } from "lucide-react";
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { usePanelLayout } from "@/lib/panel-layout";
import { usePanelPhone } from "@/lib/panel-sidebar";
import type { LocaleKey } from "@/locales";
import { useStoreDispatch } from "@/state/store-select";
import { DockedCard } from "./DockedQuestion";

/** The box above a chat's message box that takes one Needs-you card on a phone, and the message whose card it takes. */
export const NeedsYouDock = createContext<{ slot: HTMLElement | null; cardId?: string }>({ slot: null });

export type NeedsYouKind = "question" | "approval" | "failed";

/** The same words and icons as pane 2's Needs you section and its Failed badge. */
const KIND_LABEL: Record<NeedsYouKind, LocaleKey> = {
  question: "panel.needsYou.question",
  approval: "panel.needsYou.approval",
  failed: "panel.status.failed",
};

const QUIET_BUTTON = "ui-button ui-button-md rounded-full border-hairline bg-transparent text-ink-secondary hover:bg-raised hover:text-ink";

/** The card's own frame holds the row, so the row's plate goes and its words and answers scroll in what is left. */
const DOCKED_BODY = "min-h-0 flex-1 overflow-y-auto overscroll-contain [&_:is([data-ask-card],[data-error-card])]:max-w-none [&_:is([data-ask-card],[data-error-card])]:w-full [&_:is([data-ask-card],[data-error-card])]:rounded-none [&_:is([data-ask-card],[data-error-card])]:border-0 [&_:is([data-ask-card],[data-error-card])]:bg-transparent [&_:is([data-ask-card],[data-error-card])]:p-0 [&_:is([data-ask-card],[data-error-card])]:ring-0 [&_[data-error-card]]:w-full [&>div]:w-full";

/** Puts the caret in the open chat's message box, so the person can answer in their own words. */
export function replyInstead(): void {
  document.querySelector<HTMLTextAreaElement>("main[data-look=chat] [data-look=composer] textarea:not(:disabled)")?.focus();
}

/**
 * One card that moves between its row and the box above the message box. It keeps its element, so a half-written answer
 * and the caret stay when another card takes the box. `left` marks its row while it is away.
 */
function MovingCard({ slot, left, children }: { slot: HTMLElement | null; left: ReactNode; children: ReactNode }) {
  const [host] = useState(() => Object.assign(document.createElement("div"), { className: "contents" }));
  const row = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    const held = focused instanceof HTMLElement && host.contains(focused) ? focused : null;
    (slot ?? row.current)?.append(host);
    held?.focus({ preventScroll: true });
  }, [host, slot]);
  useLayoutEffect(() => () => host.remove(), [host]);
  return <>{slot && <div data-needs-you-docked="">{left}</div>}<div ref={row} className="empty:hidden" />{createPortal(children, host)}</>;
}

/**
 * Panel's Needs-you card: a question, an approval or a failure that waits on the person, with an amber edge (red for a
 * failure), pane 2's words and its buttons. On a phone it sits above the message box, outside the scroll, and the transcript keeps
 * a line in its place. Outside Panel, or once it is answered, the row draws as it always has.
 */
export function PanelNeedsYou({ kind, active, botId, cardId, children }: {
  kind: NeedsYouKind;
  /** Still waiting on the person. */
  active: boolean;
  /** The chat's bot: a failure offers its Run log. */
  botId?: string;
  /** The message the card is for. An approval has none: it is drawn at the message box already. */
  cardId?: string;
  children: ReactNode;
}) {
  const panel = usePanelLayout(), phone = usePanelPhone();
  const dock = useContext(NeedsYouDock);
  const docks = phone && (kind === "approval" || (cardId !== undefined && cardId === dock.cardId));
  const dispatch = useStoreDispatch();
  if (!(panel || phone) || !active) return <>{children}</>;
  const failed = kind === "failed";
  const Icon = failed ? CircleX : CircleAlert;
  const label = `${t("panel.section.needsYou")} · ${t(KIND_LABEL[kind])}`;
  const runLog = failed && botId !== undefined && window.ogb?.remoteClient?.active !== true;
  // An approval holds the message box until it is answered, so it offers no reply in words. A docked card sits on the box.
  const reply = kind !== "approval" && !docks;
  const head = (
    <div data-needs-you-head="" className={cn("flex shrink-0 items-center gap-1.5 text-[0.75rem] font-semibold", failed ? "text-danger" : "text-warning")}>
      <Icon size={14} aria-hidden="true" className="shrink-0" />
      <span>{label}</span>
    </div>
  );
  const card = (
    <div role="group" aria-label={label} data-needs-you={kind}
      className={cn("flex w-full max-w-[44rem] flex-col gap-2 border border-s-4 border-hairline/40 bg-card px-3.5 forced-colors:border-[CanvasText]",
        docks ? "pointer-events-auto max-h-[calc(var(--visible-height,100dvh)*0.5)] rounded-[18px] py-2" : "rounded-xl py-3",
        failed ? "border-s-danger" : "border-s-warning")}>
      {head}
      <div className={cn("min-w-0 [&_[data-ask-card]]:max-w-none [&_[data-ask-card]]:shadow-none", docks && DOCKED_BODY)}>{children}</div>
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
  if (!phone) return card;
  if (kind === "approval") return <DockedCard value={true}>{card}</DockedCard>;
  return <MovingCard slot={docks ? dock.slot : null} left={head}><DockedCard value={docks}>{card}</DockedCard></MovingCard>;
}

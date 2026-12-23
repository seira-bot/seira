import { X } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { t } from "@/lib/i18n";
import type { Bot, Group } from "@/state/store";
import { PanelPaneToolbar } from "./PanelPaneToolbar";
import { useModal, useSheetHistory, useSheetHost } from "./phone-sheet";

/** A drag of the handle this far switches the height, or closes a half-height sheet. */
const SWIPE = 60;

// Safari does not focus a tapped button, so a field that had focus before is not the opener: the header button is.
const sheetOpener = () => {
  const active = document.activeElement;
  return active instanceof HTMLElement && active.matches("button, a[href]") ? active : document.querySelector<HTMLElement>('[data-panel-pane-button="sheet"]');
};

/** Pane 4 on a phone: a modal bottom sheet, half height first, then full height. */
export function PanelSheet({ owner, label, onClose, children }: { owner: Bot | Group; label: string; onClose: () => void; children: ReactNode }) {
  const host = useSheetHost("data-panel-sheet-host");
  const [full, setFull] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<number | null>(null);
  useModal(host, sheetOpener);
  useSheetHistory(onClose);
  useEffect(() => { ref.current?.focus({ preventScroll: true }); }, []);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    onClose();
  };
  const onPointerDown = (event: PointerEvent) => { drag.current = event.clientY; };
  const onPointerUp = (event: PointerEvent) => {
    const start = drag.current;
    drag.current = null;
    if (start === null) return;
    const moved = event.clientY - start;
    if (moved < -SWIPE) setFull(true);
    else if (moved > SWIPE) { if (full) setFull(false); else onClose(); }
  };
  const handleLabel = t(full ? "sidePane.sheet.half" : "sidePane.sheet.full");
  return createPortal(
    <div className="fixed inset-0 z-50 flex flex-col justify-end">
      <div data-panel-sheet-backdrop="" aria-hidden="true" onClick={onClose} className="min-h-11 flex-1 bg-black/40" />
      <div ref={ref} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} onKeyDown={onKeyDown}
        data-panel-pane="context" data-panel-pane-tier="sheet" data-panel-sheet={full ? "full" : "half"}
        style={{ height: full ? "calc(100dvh - 2.75rem - env(safe-area-inset-top, 0px))" : "50dvh" }}
        className="flex min-h-0 flex-col rounded-t-2xl border border-b-0 border-hairline/40 bg-panel pb-[env(safe-area-inset-bottom,0px)] shadow-2xl outline-none transition-[height] duration-200 motion-reduce:transition-none">
        <button type="button" data-panel-sheet-handle="" aria-label={handleLabel} title={handleLabel}
          onClick={() => setFull(!full)} onPointerDown={onPointerDown} onPointerUp={onPointerUp} onPointerCancel={() => { drag.current = null; }}
          className="relative flex h-6 w-full before:absolute before:inset-x-0 before:-top-5 before:h-11 shrink-0 cursor-grab touch-none items-center justify-center focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus">
          <span aria-hidden="true" className="h-1 w-10 rounded-full bg-ink/20" />
        </button>
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 px-3">
          <PanelPaneToolbar owner={owner} inSheet />
          <button type="button" data-panel-sheet-close="" onClick={onClose} aria-label={t("sidePane.close")} title={t("sidePane.close")}
            className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">{children}</div>
      </div>
    </div>,
    host,
  );
}

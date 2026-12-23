import { useEffect, useRef, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { t } from "@/lib/i18n";
import { navigateThreadMenu } from "../BotProjects";
import { useModal, useSheetHistory, useSheetHost } from "./phone-sheet";

/** Panel's row menus on a phone: the menu's own items in a modal bottom sheet, under a title and over Cancel. */
export function PanelActionSheet({ title, label, opener, onClose, children }: {
  title: string;
  /** The accessible name: "Actions for …". */
  label: string;
  /** Finds the row that gets focus back. */
  opener: () => HTMLElement | null;
  onClose: () => void;
  children: ReactNode;
}) {
  const host = useSheetHost("data-panel-action-sheet-host");
  const ref = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  useModal(host, opener);
  useSheetHistory(onClose);
  useEffect(() => { ref.current?.focus({ preventScroll: true }); }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return navigateThreadMenu(event);
    if (event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };
  // The finger that held the row lifts over the sheet: a click counts only after a press that began here.
  const dropLift = (event: MouseEvent) => {
    if (pressed.current || event.detail === 0) return;
    event.preventDefault();
    event.stopPropagation();
  };
  return createPortal(
    <div className="fixed inset-0 z-50 flex select-none flex-col justify-end [-webkit-touch-callout:none]"
      onPointerDownCapture={() => { pressed.current = true; }} onClickCapture={dropLift} onContextMenu={(event) => event.preventDefault()}>
      <div data-panel-action-sheet-backdrop="" aria-hidden="true" onClick={onClose} className="min-h-11 flex-1 bg-black/40" />
      <div ref={ref} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} onKeyDown={onKeyDown} data-panel-action-sheet="" style={{ outline: "none" }}
        className="flex max-h-[calc(100dvh-2.75rem-env(safe-area-inset-top,0px))] min-h-0 flex-col rounded-t-2xl border border-b-0 border-hairline/40 bg-panel pb-[env(safe-area-inset-bottom,0px)] shadow-2xl animate-pop-in motion-reduce:animate-none">
        <h2 dir="auto" className="shrink-0 truncate px-5 pb-2 pt-4 text-[1.0625rem] font-semibold text-ink">{title}</h2>
        <div role="menu" aria-label={label}
          className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-3 pb-1 [&_button]:h-auto [&_button]:min-h-12 [&_button]:gap-3 [&_button]:whitespace-normal [&_button]:text-[1rem] [&_button]:leading-5">
          {children}
        </div>
        <div className="shrink-0 border-t border-hairline/40 p-3">
          <button type="button" data-panel-action-sheet-cancel="" onClick={onClose}
            className="flex h-12 w-full items-center justify-center rounded-xl bg-raised text-[1rem] font-medium text-ink hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
            {t("common.cancel")}
          </button>
        </div>
      </div>
    </div>,
    host,
  );
}

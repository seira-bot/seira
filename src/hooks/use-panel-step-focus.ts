import { useEffect, useRef } from "react";

type Pane = "owners" | "threads" | "chat";

const DEPTH: Record<Pane, number> = { owners: 0, threads: 1, chat: 2 };

const HEADING: Record<Exclude<Pane, "owners">, string> = {
  threads: '[data-panel-pane="threads"] h2',
  chat: "main[data-look=chat] [data-chathead-identity], main[data-look=chat] [data-look=room-header] [data-roomhead-identity]",
};

function focusTarget(target: HTMLElement | null): boolean {
  if (!target) return false;
  if (!target.matches("a[href], button, input, select, textarea, [tabindex]")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
  return document.activeElement === target;
}

/** Panel's phone steps: forward, focus lands on the step's heading; back, on the row you came from. */
export function usePanelStepFocus(pane: Pane | null, owner: { id: string; threadId?: string } | undefined, fallback: (pane: Pane) => void): void {
  const last = useRef<Pane | null>(null);
  const shown = useRef(owner);
  shown.current = owner;
  const fallbackRef = useRef(fallback);
  fallbackRef.current = fallback;
  useEffect(() => {
    const was = last.current;
    last.current = pane;
    if (!pane) return;
    const ownerNow = shown.current;
    const back = was !== null && DEPTH[pane] < DEPTH[was];
    let target: HTMLElement | null = null;
    if (back && ownerNow) {
      const id = CSS.escape(ownerNow.id);
      target = pane === "threads"
        ? ownerNow.threadId ? document.querySelector<HTMLElement>(`[data-panel-pane="threads"] [data-panel-thread="${CSS.escape(ownerNow.threadId)}"]`) : null
        : document.querySelector<HTMLElement>(`[data-sidebar-root] [data-sidebar-bot-row="${id}"], [data-sidebar-root] [data-sidebar-group-row="${id}"]`);
    } else if (!back && pane !== "owners" && was !== null) {
      target = document.querySelector<HTMLElement>(HEADING[pane]);
    }
    if (!focusTarget(target)) fallbackRef.current(pane);
  }, [pane]);
}

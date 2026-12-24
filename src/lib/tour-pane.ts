import { useEffect } from "react";

/** What a phone-width window shows one at a time: the open chat, or the list of bots with its menus. */
export type TourPane = "chat" | "list";

let current: ((pane: TourPane) => void) | null = null;

export function showTourPane(pane: TourPane): void {
  current?.(pane);
}

export function useTourPane(show: (pane: TourPane) => void): void {
  useEffect(() => {
    current = show;
    return () => {
      if (current === show) current = null;
    };
  }, [show]);
}

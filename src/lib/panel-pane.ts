import { useSyncExternalStore } from "react";
import { useMediaQuery } from "./use-media-query";

/** The four views of pane 4, the one pane right of the chat in Panel, and the two side lists that take its place. */
export type PanelPaneView = "screen" | "files" | "details" | "log";
export type PanelPaneSlot = PanelPaneView | "inbox" | "notifications";

export const PANEL_PANE_VIEWS: readonly PanelPaneView[] = ["screen", "files", "details", "log"];

/** Docked beside the chat from 1280 px, over the chat from 1024 px, its own step below, a bottom sheet on a phone. */
export type PanelPaneTier = "dock" | "overlay" | "step" | "sheet";

export const PANEL_DOCK_MIN = 1280;
export const PANEL_OVERLAY_MIN = 1024;
export const PANEL_STEP_MIN = 768;
export const PANEL_PANE_WIDTH = 360;
export const PANEL_THREADS_WIDTH = 280;
export const PANEL_CHAT_MIN = 480;

export function panelPaneTier(width: number): PanelPaneTier {
  return width >= PANEL_DOCK_MIN ? "dock" : width >= PANEL_OVERLAY_MIN ? "overlay" : width >= PANEL_STEP_MIN ? "step" : "sheet";
}

export interface PanelColumns { tier: PanelPaneTier; width: number; placesWidth: number; threadsWidth: number; paneOpen: boolean }

/** Whether pane 1 folds to its rail: always below 1280 px, and above it while the docked pane 4 would leave the chat
 * under 480 px. Without pane 4 the widest pane 1 still leaves the chat 480 px at 1280. */
export function panelFoldsPlaces({ tier, width, placesWidth, threadsWidth, paneOpen }: PanelColumns): boolean {
  if (tier !== "dock") return true;
  return paneOpen && width - placesWidth - threadsWidth - PANEL_PANE_WIDTH < PANEL_CHAT_MIN;
}

const subscribeWidth = (listener: () => void) => {
  window.addEventListener("resize", listener);
  return () => window.removeEventListener("resize", listener);
};

export function useWindowWidth(): number {
  return useSyncExternalStore(subscribeWidth, () => window.innerWidth, () => PANEL_DOCK_MIN);
}

export function usePanelPaneTier(): PanelPaneTier {
  const dock = useMediaQuery(`(min-width: ${PANEL_DOCK_MIN}px)`, true);
  const overlay = useMediaQuery(`(min-width: ${PANEL_OVERLAY_MIN}px)`, true);
  const step = useMediaQuery(`(min-width: ${PANEL_STEP_MIN}px)`, true);
  return dock ? "dock" : overlay ? "overlay" : step ? "step" : "sheet";
}

function signal<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: T) {
      if (Object.is(next, value)) return;
      value = next;
      for (const listener of Array.from(listeners)) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** Files has no store flag of its own elsewhere: an app preview opens it too. */
const filesOpen = signal(false);
export const setPanelFilesOpen = (open: boolean): void => filesOpen.set(open);
export const usePanelFilesOpen = (): boolean => useSyncExternalStore(filesOpen.subscribe, filesOpen.get, () => false);

/** Below 1024 px Panel shows one of pane 2 or the chat at a time; pane 4, when open, is the step after the chat. */
export type PanelStep = "threads" | "chat";
const step = signal<PanelStep>("chat");
export const setPanelStep = (next: PanelStep): void => step.set(next);
export const usePanelStep = (): PanelStep => useSyncExternalStore(step.subscribe, step.get, () => "chat");

/** Which slot is open, from the store flags that today's side panels already use. The first in this order wins while
 * two are briefly open together. */
export function openPanelSlots(open: {
  computer: boolean; settings: boolean; room: boolean; inspector: boolean; activity: boolean; files: boolean; preview: boolean;
  inbox: boolean; notifications: boolean;
}): PanelPaneSlot[] {
  const slots: PanelPaneSlot[] = [];
  if (open.computer) slots.push("screen");
  if (open.files || open.preview) slots.push("files");
  if (open.settings || open.room) slots.push("details");
  if (open.inspector || open.activity) slots.push("log");
  if (open.inbox) slots.push("inbox");
  if (open.notifications) slots.push("notifications");
  return slots;
}

/** One slot at a time: of the slots open now, the ones that were not open before win; the rest close. */
export function slotsToClose(before: readonly PanelPaneSlot[], now: readonly PanelPaneSlot[]): PanelPaneSlot[] {
  if (now.length < 2) return [];
  const fresh = now.filter((slot) => !before.includes(slot));
  const keep = fresh[0] ?? now[0];
  return now.filter((slot) => slot !== keep);
}

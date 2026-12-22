import { useEffect, useRef, useSyncExternalStore } from "react";
import { setPanelStep } from "./panel-pane";
import { setPanelThreadListHidden } from "./panel-thread-list";

let open = false;
const listeners = new Set<() => void>();

function set(next: boolean) {
  if (next === open) return;
  open = next;
  for (const listener of Array.from(listeners)) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Pane 2 shows Activity, the threads that need you across all bots and rooms, until a thread or a bot opens. */
export function openPanelActivity(): void {
  set(true);
  setPanelThreadListHidden(false);
  setPanelStep("threads");
}

export function closePanelActivity(): void {
  set(false);
}

export function usePanelActivityOpen(): boolean {
  return useSyncExternalStore(subscribe, () => open, () => false);
}

/** Routes every way a thread opens in Panel (pane 1, an Activity row, Ctrl/Cmd+K, a notification or a link) back to
 * the owner's thread list: once the open bot, room or thread changes, pane 2 lists that owner's threads again. Leaving
 * the Panel chat closes Activity too. */
export function usePanelActivityRouting(shown: { ownerId: string; threadId: string } | undefined): void {
  const key = shown && `${shown.ownerId}\u0000${shown.threadId}`;
  const previous = useRef(key);
  useEffect(() => {
    const before = previous.current;
    previous.current = key;
    if (key === undefined || (before !== undefined && before !== key)) closePanelActivity();
  }, [key]);
}

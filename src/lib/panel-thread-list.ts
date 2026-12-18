import { useSyncExternalStore } from "react";
import { usePanelLayout } from "./panel-layout";

export const PANEL_THREAD_LIST_KEY = "seira-panel-thread-list";

const listeners = new Set<() => void>();

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function readPanelThreadListHidden(): boolean {
  try {
    return storage()?.getItem(PANEL_THREAD_LIST_KEY) === "hidden";
  } catch {
    return false;
  }
}

function notify() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key !== PANEL_THREAD_LIST_KEY && event.key !== null) return;
  if (event.storageArea && event.storageArea !== storage()) return;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function setPanelThreadListHidden(hidden: boolean): void {
  try {
    if (hidden) storage()?.setItem(PANEL_THREAD_LIST_KEY, "hidden");
    else storage()?.removeItem(PANEL_THREAD_LIST_KEY);
  } catch {
  }
  notify();
}

export function usePanelThreadListHidden(): boolean {
  return useSyncExternalStore(subscribe, readPanelThreadListHidden, () => false);
}

/** True while pane 2 lists the threads: it is then the one place to switch threads. */
export function usePanelThreadsShown(): boolean {
  const hidden = usePanelThreadListHidden();
  return usePanelLayout() && !hidden;
}

import { useSyncExternalStore } from "react";

export const FORMAT_TOOLBAR_KEY = "seira-format-toolbar";

let sessionChoice: boolean | undefined;
const listeners = new Set<() => void>();

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function formatToolbarOpen(): boolean {
  if (sessionChoice !== undefined) return sessionChoice;
  try {
    return storage()?.getItem(FORMAT_TOOLBAR_KEY) === "1";
  } catch {
    return false;
  }
}

function notify() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key !== FORMAT_TOOLBAR_KEY && event.key !== null) return;
  if (event.storageArea && event.storageArea !== storage()) return;
  sessionChoice = undefined;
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

export function setFormatToolbarOpen(open: boolean): void {
  sessionChoice = open;
  try {
    storage()?.setItem(FORMAT_TOOLBAR_KEY, open ? "1" : "0");
  } catch {
  }
  notify();
}

export function useFormatToolbarOpen(): boolean {
  return useSyncExternalStore(subscribe, formatToolbarOpen, () => false);
}

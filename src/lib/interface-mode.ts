import { useSyncExternalStore } from "react";

import { hasPriorRun } from "./prior-run";
import { SIMPLE_ONLY } from "./simple-only";
import { windowPrefChanged } from "./window-pref-changes";

export const ADVANCED_MODE_KEY = "seira-advanced-mode";

export type InterfaceMode = "simple" | "advanced" | "panel";

let sessionChoice: InterfaceMode | undefined;
const listeners = new Set<() => void>();

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function readInterfaceMode(): InterfaceMode {
  if (SIMPLE_ONLY) return "simple";
  if (sessionChoice !== undefined) return sessionChoice;
  try {
    const store = storage();
    const stored = store?.getItem(ADVANCED_MODE_KEY);
    if (stored === "1") return "advanced";
    if (stored === "0") return "simple";
    if (stored === "panel") return "panel";
    return hasPriorRun(store) ? "advanced" : "simple";
  } catch {
    return "simple";
  }
}

/** True in Advanced and in Panel: Panel keeps every Advanced feature. */
export function readAdvancedMode(): boolean {
  return readInterfaceMode() !== "simple";
}

export function settleAdvancedModeDefault(): void {
  try {
    if (storage()?.getItem(ADVANCED_MODE_KEY) == null) setInterfaceMode(readInterfaceMode());
  } catch {
  }
}

function notify() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key !== ADVANCED_MODE_KEY && event.key !== null) return;
  if (event.storageArea && event.storageArea !== storage()) return;
  sessionChoice = undefined;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

const STORED: Record<InterfaceMode, string> = { simple: "0", advanced: "1", panel: "panel" };

export function setInterfaceMode(mode: InterfaceMode): void {
  if (SIMPLE_ONLY) return;
  sessionChoice = mode;
  try {
    storage()?.setItem(ADVANCED_MODE_KEY, STORED[mode]);
  } catch {
  }
  notify();
  windowPrefChanged();
}

/** Turning Advanced on from Panel keeps Panel, which already shows everything Advanced does. */
export function setAdvancedMode(enabled: boolean): void {
  if (enabled && readInterfaceMode() === "panel") return;
  setInterfaceMode(enabled ? "advanced" : "simple");
}

export function useInterfaceMode(): InterfaceMode {
  return useSyncExternalStore(subscribe, readInterfaceMode, () => "simple");
}

export function useAdvancedMode(): boolean {
  return useSyncExternalStore(subscribe, readAdvancedMode, () => false);
}

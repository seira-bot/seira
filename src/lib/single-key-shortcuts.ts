import { useSyncExternalStore } from "react";

export const SINGLE_KEY_SHORTCUTS_KEY = "seira-single-key-shortcuts";

const listeners = new Set<() => void>();

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** Keys with no modifier (`N`, `/`, `?`) act only while this is on (WCAG 2.1.4). */
export function readSingleKeyShortcuts(): boolean {
  try {
    return storage()?.getItem(SINGLE_KEY_SHORTCUTS_KEY) !== "off";
  } catch {
    return true;
  }
}

function notify() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key !== SINGLE_KEY_SHORTCUTS_KEY && event.key !== null) return;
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

export function setSingleKeyShortcuts(on: boolean): void {
  try {
    if (on) storage()?.removeItem(SINGLE_KEY_SHORTCUTS_KEY);
    else storage()?.setItem(SINGLE_KEY_SHORTCUTS_KEY, "off");
  } catch {
  }
  notify();
}

export function useSingleKeyShortcuts(): boolean {
  return useSyncExternalStore(subscribe, readSingleKeyShortcuts, () => true);
}

/** A single key acts only when it is on, has no Ctrl, Cmd or Alt, and is not typed into a field, a dialog or a menu. */
export function singleKeyAllowed(event: Pick<KeyboardEvent, "defaultPrevented" | "isComposing" | "repeat" | "ctrlKey" | "metaKey" | "altKey" | "target">): boolean {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return false;
  if (!readSingleKeyShortcuts()) return false;
  const target = event.target;
  return !(target instanceof HTMLElement && (
    target.isContentEditable || target.closest("input, textarea, select, dialog, [role=dialog], [role=alertdialog], [role=menu]")
  ));
}

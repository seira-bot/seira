import { useSyncExternalStore } from "react";

let opened = false;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };

export function openBriefingDeck(): void {
  if (opened) return;
  opened = true;
  emit();
}

export function closeBriefingDeck(): void {
  if (!opened) return;
  opened = false;
  emit();
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const useBriefingDeckOpen = (): boolean => useSyncExternalStore(subscribe, () => opened, () => false);

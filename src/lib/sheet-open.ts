import { useSyncExternalStore } from "react";

import { pageAsked } from "./page-asked";

const open = new Map<string, string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Shows a sheet in the page pane beside the chat. One page at a time per chat: it replaces what was open. */
export function openSheet(threadId: string, sheetId: string): void {
  pageAsked(threadId);
  if (open.get(threadId) === sheetId) return;
  open.set(threadId, sheetId);
  notify();
}

/** Only the sheet that is open clears itself. */
export function closeSheet(threadId: string, sheetId: string): void {
  if (open.get(threadId) !== sheetId) return;
  open.delete(threadId);
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useOpenSheet(threadId: string | undefined): string | undefined {
  return useSyncExternalStore(subscribe, () => (threadId === undefined ? undefined : open.get(threadId)), () => undefined);
}

import { useSyncExternalStore } from "react";

import { pageAsked } from "./page-asked";

const open = new Map<string, string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Shows a document in the page pane beside the chat. One page at a time per chat: it replaces what was open. */
export function openDocument(threadId: string, documentId: string): void {
  pageAsked(threadId);
  if (open.get(threadId) === documentId) return;
  open.set(threadId, documentId);
  notify();
}

/** Only the document that is open clears itself. */
export function closeDocument(threadId: string, documentId: string): void {
  if (open.get(threadId) !== documentId) return;
  open.delete(threadId);
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useOpenDocument(threadId: string | undefined): string | undefined {
  return useSyncExternalStore(subscribe, () => (threadId === undefined ? undefined : open.get(threadId)), () => undefined);
}

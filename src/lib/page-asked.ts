const listeners = new Set<(threadId: string) => void>();

/** The person asked to see a page of this chat, also when it is already open behind the chat. */
export function pageAsked(threadId: string): void {
  for (const listener of listeners) listener(threadId);
}

export function onPageAsked(listener: (threadId: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

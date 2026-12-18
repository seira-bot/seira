const pending = new Set<string>();

export function markAutoRetryPending(threadId: string): void {
  pending.add(threadId);
}

export function clearAutoRetryPending(threadId: string): void {
  pending.delete(threadId);
}

export function autoRetryPending(threadId: string): boolean {
  return pending.has(threadId);
}

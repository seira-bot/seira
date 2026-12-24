/** A row that is no last word of the conversation. The app's own line that a goal is done is none, so a failed turn above it
 * keeps its Retry. */
export function isReceipt(message: { kind: string; goalDone?: unknown }): boolean {
  return message.goalDone !== undefined || message.kind === "digest" || message.kind === "compaction" || message.kind === "call";
}

export function lastNonReceipt<T extends { kind: string; goalDone?: unknown }>(messages: readonly T[] | undefined): T | undefined {
  if (!messages) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (!isReceipt(messages[i]!)) return messages[i];
  }
  return undefined;
}

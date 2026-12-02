import { threadReplyCounts } from "./message-db.ts";
import { PublicError } from "./public-error.ts";
import type { Message } from "./store.ts";

const THREAD_KINDS = new Set<Message["kind"]>(["text", "widget", "app"]);

/** The root a new room line joins, or undefined for a line outside any thread. A line may name any message of a
 * thread: it joins that thread's root, so a reply to a reply stays one level. With no name, a reply to a line that is
 * in a thread joins that thread. */
export function threadRootFor(messages: readonly Message[], value: unknown, replyTo?: Message): string | undefined {
  if (value === undefined || value === null || value === "") return replyTo?.threadRootId;
  if (typeof value !== "string") throw new PublicError("threadRootId must be a message id", 400);
  const target = messages.find((message) => message.id === value);
  if (!target || !THREAD_KINDS.has(target.kind) || !target.text?.trim()) {
    throw new PublicError("the message that starts the thread is no longer available", 404);
  }
  return target.threadRootId ?? target.id;
}

/** The page's messages with `replyCount` on each thread root that has replies. The count covers the whole log, not the page. */
export function withReplyCounts<T extends Message | Record<string, unknown>>(
  threadId: string,
  messages: readonly T[],
  count: typeof threadReplyCounts = threadReplyCounts,
): T[] {
  const counts = count(threadId, messages.map((message) => (message as Message).id));
  if (counts.size === 0) return messages as T[];
  return messages.map((message) => {
    const replies = counts.get((message as Message).id);
    return replies ? { ...message, replyCount: replies } : message;
  });
}

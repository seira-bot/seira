import type { Message } from "@/state/store";

const THREAD_LINE_KINDS = new Set<Message["kind"]>(["text", "widget", "app"]);

/** What a person or a bot says in a room: a thread can start from it, and in a thread it counts as a reply. */
export function isThreadLine(message: Pick<Message, "kind">): boolean {
  return THREAD_LINE_KINDS.has(message.kind);
}

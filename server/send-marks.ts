import type { Message } from "./store.ts";

/** What a send asks of the line it becomes. The line, and its place in a queue, keep it, so it outlives a wait and a restart. */
export type SendMarks = Pick<Message, "memoryUpkeep" | "waited">;

/** The marks of the sends being accepted now, by thread and send id. */
const marked = new Map<string, SendMarks>();
const sendKey = (threadId: string, sendId: string) => `${threadId}\n${sendId}`;

export function sendMarks(line: SendMarks | undefined): SendMarks {
  return { ...(line?.memoryUpkeep === false ? { memoryUpkeep: false } : {}), ...(line?.waited ? { waited: true } : {}) };
}

export function markSend(threadId: string, sendId: string, marks: SendMarks): void {
  marked.set(sendKey(threadId, sendId), sendMarks(marks));
}

/** The fields for the line, or the queued line, this send becomes. The marks are used up, so no other line can carry them. */
export function takeSendMarks(threadId: string, sendId: string | undefined): SendMarks {
  if (sendId === undefined) return {};
  const key = sendKey(threadId, sendId), marks = marked.get(key);
  marked.delete(key);
  return marks ?? {};
}

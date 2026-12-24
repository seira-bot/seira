import type { InboxBeside } from "../../shared/inbox.ts";
import type { GroupRecord, Message, Store } from "../store.ts";

/** How long after or before a line a reply still belongs to the same work when nobody wrote in between. */
export const SAME_WORK_MS = 10 * 60_000;

const NOT_A_REPLY = new Set<string>(["activity", "screen", "digest", "compaction", "burst", "call"]);
/** A bot's words that are no line of an inbox: such a line is listed by itself. */
const isReply = (message: Message): boolean => message.role === "bot" && !message.inbox && !NOT_A_REPLY.has(message.kind);

/** The line one person's reading of a conversation has reached, as the server keeps it for everyone who shares one mark. */
export function readLineOf(store: Pick<Store, "bot" | "groupByThread" | "taskByThread">, botId: string, threadId: string): string | undefined {
  const group: GroupRecord | undefined = store.groupByThread(threadId);
  if (!group) return store.taskByThread(botId, threadId)?.lastReadMessageId;
  return group.tasks?.find((task) => task.threadId === threadId)?.lastReadMessageId ?? (group.threadId === threadId ? group.lastReadMessageId : undefined);
}

/** Where what this person has not read begins: after their read line, and after their own last words. */
const unreadFrom = (messages: readonly Message[], readUpTo: string | undefined, own: (message: Message) => boolean): number =>
  Math.max(messages.findLastIndex((message) => message.id === readUpTo), messages.findLastIndex(own)) + 1;

/** What else this person has not read in the conversation an inbox line is about. A reply after someone wrote there, or
 * long before or after the line, is another reply: the line does not stand for it. */
export function besideLine(messages: readonly Message[], line: { id?: string; at: number }, readUpTo: string | undefined, own: (message: Message) => boolean): InboxBeside {
  const posted = messages.findLastIndex((message) => message.id === line.id);
  const place = posted >= 0 ? posted : messages.findLastIndex((message) => message.at <= line.at);
  let beside: InboxBeside = "nothing";
  for (let index = unreadFrom(messages, readUpTo, own); index < messages.length; index++) {
    const message = messages[index]!;
    if (!isReply(message)) continue;
    const between = index > place ? messages.slice(place + 1, index) : messages.slice(index + 1, place + 1);
    if (Math.abs(message.at - line.at) > SAME_WORK_MS || between.some((one) => one.role === "user")) return "reply";
    if (index > place) beside = "more";
  }
  return beside;
}

/** Whether the conversation that holds an inbox has a reply of its bot, apart from the lines, that its person has not read. */
export const hasUnreadReply = (messages: readonly Message[], readUpTo: string | undefined, own: (message: Message) => boolean): boolean =>
  messages.slice(unreadFrom(messages, readUpTo, own)).some(isReply);

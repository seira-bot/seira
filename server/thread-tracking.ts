// Tracked work: a conversation that a person marked as work, for the Board. The mark is on the thread's record. A change
// also writes one system line in the thread, which carries `tracking`. Security invariant: only addTrackingLine sets that
// field, so a reader trusts it and never the words of a line, which a bot or a person can write too.
import type { ServerLineKey } from "./server-lines.ts";
import { serverLine } from "./server-lines.ts";
import type { BotRecord, GroupRecord, Message, Store } from "./store.ts";

export type TrackingChange = NonNullable<Message["tracking"]>;
type TrackMark = { tracked?: true; untrackedAt?: number };
export type TrackingStore = Pick<Store, "botByThread" | "groupByThread" | "taskByThread" | "groupTaskByThread" | "patchTask" | "patchGroupTask" | "appendMessage">;

const LINES: Record<TrackingChange, ServerLineKey> = {
  tracked: "server.tracking.tracked",
  untracked: "server.tracking.untracked",
  renamed: "server.tracking.renamed",
};

export type TrackedThread =
  | { kind: "bot"; bot: BotRecord; task: NonNullable<ReturnType<Store["taskByThread"]>> }
  | { kind: "room"; room: GroupRecord; task: NonNullable<ReturnType<Store["groupTaskByThread"]>> };

/** The conversation with its record; null for one that cannot be work of its own (none, or a bot-to-bot channel). */
export function trackableThread(store: TrackingStore, threadId: string): TrackedThread | null {
  const bot = store.botByThread(threadId, true);
  if (bot) {
    const task = store.taskByThread(bot.id, threadId);
    return task ? { kind: "bot", bot, task } : null;
  }
  const room = store.groupByThread(threadId);
  const task = room && !room.dm ? store.groupTaskByThread(room.id, threadId) : undefined;
  return room && task ? { kind: "room", room, task } : null;
}

function addTrackingLine(store: TrackingStore, threadId: string, tracking: TrackingChange, language: string | undefined, title = ""): void {
  store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: `notice: ${serverLine(language, LINES[tracking], { title })}`, ok: true }, tracking });
}

/** Marks the conversation as tracked, or takes the mark away; false when it already was so, and then no line is written.
 * `untrackedAt` stays until a person tracks the conversation again. */
export function setTracked(store: TrackingStore, thread: TrackedThread, tracked: boolean, language: string | undefined, now = Date.now()): boolean {
  const { task } = thread;
  if ((task.tracked === true) === tracked) return false;
  if (thread.kind === "bot") store.patchTask(thread.bot.id, task.threadId, tracked ? { tracked: true, untrackedAt: undefined } : { tracked: undefined, untrackedAt: now });
  else store.patchGroupTask(thread.room.id, task.threadId, tracked ? { tracked: true, untrackedAt: null } : { tracked: null, untrackedAt: now });
  addTrackingLine(store, task.threadId, tracked ? "tracked" : "untracked", language);
  return true;
}

/** Gives the tracked work a title; false when it already has it, and then no line is written. */
export function renameTracked(store: TrackingStore, thread: TrackedThread, title: string, language: string | undefined): boolean {
  const { task } = thread;
  const before = task.title;
  if (title === before) return false;
  const renamed = thread.kind === "bot" ? store.patchTask(thread.bot.id, task.threadId, { title }) : store.patchGroupTask(thread.room.id, task.threadId, { title });
  if (!renamed || renamed.title === before) return false;
  addTrackingLine(store, task.threadId, "renamed", language, renamed.title);
  return true;
}

/** In how many conversations of one chat (a bot's, or a room's) the person's last word is "Don't track". */
export const dontTrackCount = (chat: { tasks?: readonly TrackMark[] }): number =>
  (chat.tasks ?? []).filter((task) => task.tracked !== true && task.untrackedAt !== undefined).length;

import type { WireTask } from "../../shared/wire";

const RECENT_MS = 14 * 24 * 60 * 60 * 1000;

/** The chat to point a person at when the one they are in is empty: the chat they came from when it still has messages
 * in it, else the bot's newest open chat that has messages in it and was active lately. Null when there is none. */
export function threadToContinue(tasks: readonly WireTask[] | undefined, currentThreadId: string, now = Date.now(), cameFromThreadId?: string): WireTask | null {
  const openWithMessages = (task: WireTask) =>
    task.threadId !== currentThreadId && !task.routineRunId && task.archivedAt === undefined && !task.closedBy && (task.updatedAt ?? task.createdAt) > task.createdAt;
  const earlier = cameFromThreadId ? tasks?.find((task) => task.threadId === cameFromThreadId) : undefined;
  if (earlier && openWithMessages(earlier)) return earlier;
  let newest: WireTask | null = null;
  for (const task of tasks ?? []) {
    if (!openWithMessages(task)) continue;
    const active = task.updatedAt ?? task.createdAt;
    if (now - active > RECENT_MS) continue;
    if (!newest || active > (newest.updatedAt ?? newest.createdAt)) newest = task;
  }
  return newest;
}

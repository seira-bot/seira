import type { BotRecord, GroupRecord, GroupTaskRecord, StoreChange, TaskRecord } from "./store.ts";
import * as mdb from "./message-db.ts";
import { buildTask } from "./task-record.ts";
import { mirrorActiveGroupTask, refreshGroupUnread } from "./group-task-state.ts";
import { nextOpenThread } from "../shared/wire.ts";
import { uploadNamesIn } from "./host/delete-leftovers.ts";
import { isLiveTask, isTrashed } from "./thread-trash.ts";

export type TrashedThread = { owner: { kind: "bot" | "group"; id: string }; task: (TaskRecord | GroupTaskRecord) & { trashedAt: number } };

export interface ThreadTrashHost {
  bots(): readonly BotRecord[];
  groups(): readonly GroupRecord[];
  bot(id: string): BotRecord | null;
  group(id: string): GroupRecord | undefined;
  commitBot(bot: BotRecord, action: string, change: () => void): void;
  commitGroup(group: GroupRecord, action: string, change: () => void): void;
  emit(change: StoreChange): void;
  mirrorActiveTask(bot: BotRecord, task: TaskRecord): void;
  refreshBotActivity(bot: BotRecord): void;
  taskByThread(botId: string, threadId: string): TaskRecord | undefined;
  threadsGoing(threadIds: readonly string[]): void;
  threadSessions(threadId: string): string[];
  /** True when every saved upload and session and the thread's box uploads are gone or rightly kept; false when one stays and the removal must run again. */
  removeThreadLeftovers(threadId: string, saved: { uploads: readonly string[]; sessions: readonly string[] }): boolean;
  /** False when a log of the thread is still on disk. */
  deleteThreadRecord(threadId: string, dbAlreadyDeleted: boolean): boolean;
}

export function taskCountsAsBotUnread(task: { unread?: boolean; routineRunId?: string; trashedAt?: number }): boolean {
  return Boolean(task.unread) && !task.routineRunId && isLiveTask(task);
}

export class ThreadTrashStore {
  private cache: Set<string> | null = null;
  private readonly removing = new Set<string>();

  private readonly host: ThreadTrashHost;

  constructor(host: ThreadTrashHost) { this.host = host; }

  invalidate(): void { this.cache = null; }

  /** Whether the thread is in the Trash and so gone for every read and write, except the Trash routes and the removal. */
  isTrashed(threadId: string): boolean {
    return this.threadIds().has(threadId) && !this.removing.has(threadId);
  }

  threadIds(): ReadonlySet<string> {
    if (this.cache) return this.cache;
    const ids = new Set<string>();
    for (const owner of [...this.host.bots(), ...this.host.groups()]) for (const task of owner.tasks ?? []) if (task.trashedAt !== undefined) ids.add(task.threadId);
    return (this.cache = ids);
  }

  /** Threads whose interrupted removal still has to delete this upload: their messages are gone, so only the saved names tie the upload to them. */
  threadsRemovingUpload(name: string): string[] {
    const out: string[] = [];
    for (const owner of [...this.host.bots(), ...this.host.groups()]) for (const task of owner.tasks ?? []) if (task.purgeUploads?.includes(name)) out.push(task.threadId);
    return out;
  }

  /** Every conversation in a Trash, with its owner. */
  threads(): TrashedThread[] {
    const out: TrashedThread[] = [];
    for (const bot of this.host.bots()) for (const task of bot.tasks ?? []) if (task.trashedAt !== undefined) out.push({ owner: { kind: "bot", id: bot.id }, task: { ...task, trashedAt: task.trashedAt } });
    for (const group of this.host.groups()) for (const task of group.tasks ?? []) if (task.trashedAt !== undefined) out.push({ owner: { kind: "group", id: group.id }, task: { ...task, trashedAt: task.trashedAt } });
    return out;
  }

  trashTasks(botId: string, threadIds: string[], at: number): { bot: BotRecord; trashed: string[]; missing: string[] } | null {
    const { host } = this;
    const bot = host.bot(botId);
    if (!bot?.tasks) return null;
    const live = new Set(bot.tasks.filter(isLiveTask).map((t) => t.threadId));
    const unique = [...new Set(threadIds)];
    const trashed = unique.filter((id) => live.has(id));
    const missing = unique.filter((id) => !live.has(id));
    if (!trashed.length) return { bot, trashed, missing };
    const doomed = new Set(trashed);
    host.commitBot(bot, "the thread deletion", () => {
      for (const task of bot.tasks!) if (doomed.has(task.threadId)) task.trashedAt = at;
      const visible = nextOpenThread(bot.tasks!.filter(isLiveTask)) ?? buildTask(bot);
      if (!bot.tasks!.includes(visible)) bot.tasks = [visible, ...bot.tasks!];
      if (doomed.has(bot.threadId) || host.taskByThread(botId, bot.threadId)?.routineRunId) host.mirrorActiveTask(bot, visible);
      bot.unread = bot.tasks!.some(taskCountsAsBotUnread);
      host.refreshBotActivity(bot);
    });
    for (const id of trashed) host.emit({ type: "thread.trashed", threadId: id });
    host.emit({ type: "bot", botId });
    return { bot, trashed, missing };
  }

  /** Null when nothing may go: no such channel, a bot-to-bot channel, or a request that would leave it with no task. */
  deleteGroupTasks(groupId: string, threadIds: string[]): { group: GroupRecord; deleted: string[]; missing: string[] } | null {
    const { host } = this;
    const group = host.group(groupId);
    if (!group || group.dm || !group.tasks) return null;
    const present = new Set(group.tasks.map((task) => task.threadId));
    const unique = [...new Set(threadIds)];
    const deleted = unique.filter((id) => present.has(id));
    const missing = unique.filter((id) => !present.has(id));
    if (!deleted.length) return { group, deleted, missing };
    if (!group.tasks.some((task) => isLiveTask(task) && !deleted.includes(task.threadId))) return null;
    const doomed = new Set(deleted); host.threadsGoing(deleted);
    mdb.deleteThreads(deleted, () => host.commitGroup(group, "the thread deletion", () => {
      group.tasks = group.tasks!.filter((task) => !doomed.has(task.threadId));
      if (doomed.has(group.threadId)) mirrorActiveGroupTask(group, group.tasks.find(isLiveTask)!);
      refreshGroupUnread(group);
    }));
    for (const id of deleted) host.deleteThreadRecord(id, true);
    host.emit({ type: "group", groupId });
    return { group, deleted, missing };
  }

  deleteTasks(botId: string, threadIds: string[]): { bot: BotRecord; deleted: string[]; missing: string[] } | null {
    const { host } = this;
    const bot = host.bot(botId);
    if (!bot?.tasks) return null;
    const present = new Set(bot.tasks.map((t) => t.threadId));
    const unique = [...new Set(threadIds)];
    const deleted = unique.filter((id) => present.has(id));
    const missing = unique.filter((id) => !present.has(id));
    if (!deleted.length) return { bot, deleted, missing };
    const doomed = new Set(deleted); host.threadsGoing(deleted);
    mdb.deleteThreads(deleted, () => host.commitBot(bot, "the thread deletion", () => {
      const kept = bot.tasks!.filter((t) => !doomed.has(t.threadId));
      const visible = nextOpenThread(kept.filter(isLiveTask)) ?? buildTask(bot);
      bot.tasks = kept.includes(visible) ? kept : [visible, ...kept];
      if (doomed.has(bot.threadId) || host.taskByThread(botId, bot.threadId)?.routineRunId) host.mirrorActiveTask(bot, visible);
      bot.unread = bot.tasks.some(taskCountsAsBotUnread);
      host.refreshBotActivity(bot);
    }));
    for (const id of deleted) host.deleteThreadRecord(id, true);
    host.emit({ type: "bot", botId });
    return { bot, deleted, missing };
  }

  restoreTask(botId: string, threadId: string): BotRecord | null {
    const { host } = this;
    const bot = host.bot(botId);
    const task = bot?.tasks?.find((t) => t.threadId === threadId && isTrashed(t) && t.purgingAt === undefined);
    if (!bot || !task) return null;
    host.commitBot(bot, "the thread restore", () => {
      delete task.trashedAt;
      task.keptSince = Date.now();
      bot.unread = bot.tasks!.some(taskCountsAsBotUnread);
      host.refreshBotActivity(bot);
    });
    host.emit({ type: "bot", botId });
    host.emit({ type: "thread.restored", threadId });
    return bot;
  }

  /** Null when nothing may go: no such channel, a bot-to-bot channel, or a request that would leave it with no thread. */
  trashGroupTasks(groupId: string, threadIds: string[], at: number): { group: GroupRecord; trashed: string[]; missing: string[] } | null {
    const { host } = this;
    const group = host.group(groupId);
    if (!group || group.dm || !group.tasks) return null;
    const live = group.tasks.filter(isLiveTask);
    const present = new Set(live.map((task) => task.threadId));
    const unique = [...new Set(threadIds)];
    const trashed = unique.filter((id) => present.has(id));
    const missing = unique.filter((id) => !present.has(id));
    if (trashed.length >= live.length) return null;
    if (!trashed.length) return { group, trashed, missing };
    const doomed = new Set(trashed);
    host.commitGroup(group, "the thread deletion", () => {
      for (const task of group.tasks!) if (doomed.has(task.threadId)) task.trashedAt = at;
      if (doomed.has(group.threadId)) mirrorActiveGroupTask(group, group.tasks!.find(isLiveTask)!);
      refreshGroupUnread(group);
    });
    for (const id of trashed) host.emit({ type: "thread.trashed", threadId: id });
    host.emit({ type: "group", groupId });
    return { group, trashed, missing };
  }

  restoreGroupTask(groupId: string, threadId: string): GroupRecord | null {
    const { host } = this;
    const group = host.group(groupId);
    const task = group?.tasks?.find((t) => t.threadId === threadId && isTrashed(t) && t.purgingAt === undefined);
    if (!group || group.dm || !task) return null;
    host.commitGroup(group, "the thread restore", () => { delete task.trashedAt; refreshGroupUnread(group); });
    host.emit({ type: "group", groupId });
    host.emit({ type: "thread.restored", threadId });
    return group;
  }

  private removalMark(threadId: string, at: number): Pick<TaskRecord, "purgingAt" | "purgeUploads" | "purgeSessions"> {
    const uploads = uploadNamesIn(mdb.prepared("SELECT json FROM messages WHERE thread_id = ?").all(threadId).map((row) => String((row as { json: string }).json)).join("\n"));
    const sessions = this.host.threadSessions(threadId);
    return { purgingAt: at, ...(uploads.length ? { purgeUploads: uploads } : {}), ...(sessions.length ? { purgeSessions: sessions } : {}) };
  }

  /** Marks trashed threads so that their own files go too. From here Restore refuses them, and only a `purge` told that the files are gone removes the record. */
  beginClear(botId: string, threadIds: readonly string[], at: number): string[] {
    const bot = this.host.bot(botId);
    const tasks = (bot?.tasks ?? []).filter((task) => threadIds.includes(task.threadId) && isTrashed(task) && task.purgingAt === undefined);
    if (!bot || !tasks.length) return [];
    const marks = tasks.map((task) => this.removalMark(task.threadId, at));
    this.host.commitBot(bot, "the history clear", () => tasks.forEach((task, index) => Object.assign(task, marks[index], { purgeFiles: true })));
    return tasks.map((task) => task.threadId);
  }

  /** The removal of a trashed thread, in steps that each repeat safely: the record keeps `purgingAt` and the names of its uploads and engine sessions until those and its box uploads are gone, so a stop or a failed clean-up leaves a removal the next sweep finishes. False when the thread is not in the Trash or a file stays. */
  purge(owner: { kind: "bot" | "group"; id: string }, threadId: string, at: number, filesGone = false): boolean {
    const { host } = this;
    const bot = owner.kind === "bot" ? host.bot(owner.id) : undefined;
    const group = owner.kind === "group" ? host.group(owner.id) : undefined;
    const task = (bot ?? group)?.tasks?.find((t) => t.threadId === threadId && isTrashed(t));
    if (!task || ("purgeFiles" in task && !filesGone)) return false;
    const commit = (action: string, change: () => void) => bot ? host.commitBot(bot, action, change) : host.commitGroup(group!, action, change);
    this.removing.add(threadId);
    try {
      if (task.purgingAt === undefined) {
        const mark = this.removalMark(threadId, at);
        commit("the thread removal", () => { Object.assign(task, mark); });
      }
      host.threadsGoing([threadId]);
      mdb.deleteThreads([threadId]);
      const logsGone = host.deleteThreadRecord(threadId, true);
      if (!host.removeThreadLeftovers(threadId, { uploads: task.purgeUploads ?? [], sessions: task.purgeSessions ?? [] }) || !logsGone) return false;
      commit("the thread removal", () => {
        if (bot) bot.tasks = bot.tasks!.filter((t) => t.threadId !== threadId);
        else group!.tasks = group!.tasks!.filter((t) => t.threadId !== threadId);
      });
    } finally { this.removing.delete(threadId); }
    return true;
  }
}

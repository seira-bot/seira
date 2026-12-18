import type { GroupTask } from "../shared/wire.ts";
import type { GroupRecord, Store } from "./store.ts";
import { isLiveTask } from "./thread-trash.ts";

export function groupTasks(group: GroupRecord | undefined): GroupTask[] {
  return group?.dm ? [] : (group?.tasks ?? []).filter(isLiveTask);
}

export function activeGroupTask(group: GroupRecord | undefined): GroupTask | undefined {
  return group?.tasks?.find((task) => task.threadId === group.threadId && isLiveTask(task));
}

export function groupTaskByThread(group: GroupRecord | undefined, threadId: string): GroupTask | undefined {
  return group?.dm ? undefined : group?.tasks?.find((task) => task.threadId === threadId && isLiveTask(task));
}

export function findActiveGroupTurn(
  botId: string,
  groups: readonly GroupRecord[],
  groupTurnOperations: ReadonlyMap<string, ReadonlySet<{ cancelled: boolean; botIds: ReadonlySet<string>; threadId: string }>>,
  groupSpeakers: ReadonlyMap<string, { botId: string }>,
): { group: GroupRecord; threadId: string } | null {
  for (const group of groups) {
    for (const operation of groupTurnOperations.get(group.id) ?? []) {
      if (!operation.cancelled && operation.botIds.has(botId)) {
        return { group, threadId: operation.threadId };
      }
    }
    for (const [threadId, speaker] of groupSpeakers) {
      if (speaker.botId !== botId) continue;
      const ownsThread = group.dm
        ? group.threadId === threadId
        : Boolean(groupTaskByThread(group, threadId));
      if (ownsThread) return { group, threadId };
    }
    if (group.busyBotId === botId) {
      return { group, threadId: group.threadId };
    }
  }
  return null;
}

export function mirrorActiveGroupTask(group: GroupRecord, task: GroupTask): void {
  Object.assign(group, { threadId: task.threadId, pinnedCwd: task.pinnedCwd, pinnedMessageId: task.pinnedMessageId,
    lastReadMessageId: task.lastReadMessageId });
}

export function migrateGroupTaskRead(group: GroupRecord, active: GroupTask): boolean {
  let changed = false;
  if (group.lastReadMessageId && !active.lastReadMessageId) {
    active.lastReadMessageId = group.lastReadMessageId;
    changed = true;
  }
  if (group.unread && !group.tasks?.some((task) => task.unread)) {
    active.unread = true;
    changed = true;
  }
  return changed;
}

export function syncGroupReadPatch(group: GroupRecord, patch: Partial<Pick<GroupRecord, "unread" | "lastReadMessageId">>): void {
  if (group.dm) return;
  const active = group.tasks?.find((task) => task.threadId === group.threadId);
  if (patch.unread !== undefined) {
    if (active) active.unread = patch.unread;
    group.unread = Boolean(group.tasks?.some((task) => task.unread && isLiveTask(task)));
  }
  if (patch.lastReadMessageId && active) active.lastReadMessageId = patch.lastReadMessageId;
}

export function setGroupTaskRead(group: GroupRecord, task: GroupTask, unread: boolean, lastReadMessageId?: string): void {
  task.unread = unread;
  group.unread = Boolean(group.tasks?.some((candidate) => candidate.unread && isLiveTask(candidate)));
  if (!unread && lastReadMessageId) {
    task.lastReadMessageId = lastReadMessageId;
    if (task.threadId === group.threadId) group.lastReadMessageId = lastReadMessageId;
  }
}

export function refreshGroupUnread(group: GroupRecord): void {
  group.unread = Boolean(group.tasks?.some((task) => task.unread && isLiveTask(task)));
}

export function markRoomThreadUnread(store: Pick<Store, "patchGroup" | "markGroupThreadUnread">, groupId: string, threadId: string): void {
  if (!store.markGroupThreadUnread(groupId, threadId, true)) store.patchGroup(groupId, { unread: true });
}

export function markGroupThreadUnreadAfterTurn(store: Pick<Store, "patchGroup" | "markGroupThreadUnread">,
  groupId: string, threadId: string, busyBotId: string | null): void {
  store.patchGroup(groupId, { busyBotId });
  store.markGroupThreadUnread(groupId, threadId, true);
}

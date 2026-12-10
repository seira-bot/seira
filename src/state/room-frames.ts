// A room's frames and answers: a frame naming another thread without its transcript is stale, an answer overtaken by a
// newer switch in the same room is dropped, and a snapshot keeps what streamed into the shown thread while it was out.
import { optimisticMessageId } from "./optimistic-send";
import { mergeTaskStamps } from "./thread-stamps";
import type { Action, AppState, Group, Message } from "./store";
import { closeTrayUnlessShown } from "./thread-navigation";

type GroupPatch = Partial<Group> & { id: string };

/** A `select` that names the thread it is about to open, when that is not the one the owner has open now. */
export const leavesOpenThread = (action: { thread?: string }, openNow: string | undefined): boolean => action.thread !== undefined && action.thread !== openNow;

/** The thread of a room that a `select` reads: the one it names, else the one the room has open; undefined when that thread is not unread. */
export function roomThreadToRead(room: Pick<Group, "threadId" | "tasks" | "unread" | "switchingTo"> | undefined, thread?: string): string | undefined {
  if (!room || room.switchingTo || leavesOpenThread({ thread }, room.threadId)) return undefined;
  const id = thread ?? room.threadId;
  return (room.tasks?.find((task) => task.threadId === id)?.unread ?? room.unread) ? id : undefined;
}

export function roomSwitchStarted(state: AppState, groupId: string, threadId: string): AppState {
  const next = state.selectedId === groupId && state.activeView === "chat"
    ? { ...closeTrayUnlessShown(state, groupId, threadId), forkPanel: null } : state;
  return { ...next, groups: next.groups.map((group) => group.id === groupId ? { ...group, switchingTo: threadId } : group) };
}

/** A room frame's fields that describe the room as a whole, not the thread the server has open. */
function roomFieldsOnly({
  threadId: _threadId, pinnedCwd: _pinnedCwd, pinnedMessageId: _pinnedMessageId, usage: _usage,
  memberContext: _memberContext, busyBotId: _busyBotId, turnStartedAt: _turnStartedAt, ...room
}: GroupPatch): GroupPatch {
  return { ...room, section: room.section };
}

function foldSnapshotOntoStreamed(
  current: readonly Message[],
  heldAtStart: ReadonlySet<Message>,
  snapshot: readonly Message[],
): Message[] {
  const snapshotIds = new Set(snapshot.map((message) => message.id));
  const confirmedSends = new Set(snapshot.flatMap((message) => (message.sendId ? [message.sendId] : [])));
  const streamed = new Map(current.filter((message) => !heldAtStart.has(message)).map((message) => [message.id, message]));
  const firstShared = current.findIndex((message) => snapshotIds.has(message.id));
  const tail = current.filter((message, index) => {
    if (snapshotIds.has(message.id)) return false;
    if (message.sendId && message.id === optimisticMessageId(message.sendId)) return !confirmedSends.has(message.sendId);
    return index >= firstShared && streamed.has(message.id);
  });
  return [...snapshot.map((message) => streamed.get(message.id) ?? message), ...tail];
}

/** The rooms after a room frame or answer. The caller fences the transcript generation when it carries messages. */
export function patchedGroups(groups: Group[], group: GroupPatch): Group[] {
  const shown = groups.find((g) => g.id === group.id);
  // The server sends a transcript whenever a room changes thread, so a frame naming another thread without one is stale.
  const patch = shown && !group.messages && typeof group.threadId === "string" && group.threadId !== shown.threadId
    ? roomFieldsOnly(group)
    : group;
  if (!shown) return [{ ...(patch.description === null ? { ...patch, description: undefined } : patch) as Group, messages: patch.messages ?? [] }, ...groups];
  return groups.map((g) => (g.id === patch.id ? {
    ...g, ...patch,
    section: typeof patch.threadId === "string" || Object.hasOwn(patch, "section") ? patch.section : g.section,
    description: Object.hasOwn(patch, "description") ? (patch.description ?? undefined) : g.description,
    tasks: patch.tasks ? mergeTaskStamps(g.tasks, patch.tasks) : g.tasks,
    turnTimeoutMinutes: Object.hasOwn(patch, "turnTimeoutMinutes") ? (patch.turnTimeoutMinutes ?? undefined) : g.turnTimeoutMinutes,
    messages: patch.messages ?? g.messages,
    hasMore: patch.messages ? Boolean(patch.hasMore) : g.hasMore,
  } : g));
}

/** What a room answer patches, or null when a newer transcript of its thread arrived while it was on its way. */
export function snapshotPatch(state: AppState, { group, since, heldAtStart }: Extract<Action, { type: "groupSnapshot" }>): GroupPatch | null {
  if (!group.messages || !group.threadId) return group;
  if ((state.transcriptGeneration[group.threadId] ?? 0) !== (since[group.threadId] ?? 0)) return null;
  const shown = state.groups.find((g) => g.id === group.id);
  return shown?.threadId === group.threadId
    ? { ...group, messages: foldSnapshotOntoStreamed(shown.messages, new Set(heldAtStart), group.messages) }
    : group;
}

/** `roomAnswer(groupId, navigates)` before a room request; its result handles the answer. A switch counts as navigation. */
export function roomAnswers(current: () => AppState, dispatch: (action: Action) => void, readOpened: (groupId: string) => void = (id) => dispatch({ type: "select", id })) {
  const navigation = new Map<string, number>();
  return (groupId: string, navigates: boolean) => {
    const revision = (navigation.get(groupId) ?? 0) + (navigates ? 1 : 0);
    navigation.set(groupId, revision);
    const { transcriptGeneration: since, groups } = current();
    const heldAtStart = groups.find((group) => group.id === groupId)?.messages ?? [];
    return (r: { group?: GroupPatch } | undefined) => {
      if (navigation.get(groupId) !== revision) return;
      const requested = navigates ? current().groups.find((group) => group.id === groupId)?.switchingTo : undefined;
      if (r?.group) dispatch({ type: "groupSnapshot", group: r.group, since, heldAtStart });
      if (navigates && current().groups.some((group) => group.id === groupId && group.switchingTo)) dispatch({ type: "groupNavigationSettled", groupId });
      const after = current();
      if (requested && r?.group?.threadId === requested && after.selectedId === groupId && after.activeView === "chat"
        && after.groups.some((group) => group.id === groupId && group.threadId === requested)) readOpened(groupId);
    };
  };
}

import { composerDraftIsEmpty } from "@/lib/drafts";
import { isUntitledTaskTitle } from "@/lib/task-title";
import type { Action, AppState } from "./store";

const TRAIL_LIMIT = 200;

/** The thread each thread was opened from, in this window only. */
const cameFrom = new Map<string, string>();

export function threadCameFrom(threadId: string): string | undefined {
  return cameFrom.get(threadId);
}

function rememberCameFrom(threadId: string, from: string): void {
  cameFrom.delete(threadId);
  cameFrom.set(threadId, from);
  if (cameFrom.size > TRAIL_LIMIT) cameFrom.delete(cameFrom.keys().next().value!);
}

const created = new Set<string>();
const claimers = new Set<() => void>();

const threadKey = (room: boolean, ownerId: string, threadId: string): string => `${room ? "group" : "bot"}:${ownerId}:${threadId}`;

/** The server made `threadId` for this "+ New thread" click. Only a thread named here is ever cleaned up as a draft. */
export function noteNewThread(action: Action, threadId: string | undefined): void {
  if (!threadId) return;
  if (action.type === "newTask" && !action.continueFrom) created.add(threadKey(false, action.botId, threadId));
  else if (action.type === "newGroupTask") created.add(threadKey(true, action.groupId, threadId));
  else return;
  if (created.size > TRAIL_LIMIT) created.delete(created.values().next().value!);
  for (const claim of claimers) claim();
}

interface Viewing { ownerId: string; threadId: string; room: boolean }

function viewing(state: AppState): Viewing | null {
  if (state.activeView !== "chat" || !state.selectedId) return null;
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  if (bot) return { ownerId: bot.id, threadId: bot.threadId, room: false };
  const room = state.groups.find((candidate) => candidate.id === state.selectedId);
  return room && !room.dm ? { ownerId: room.id, threadId: room.threadId, room: true } : null;
}

const same = (a: Viewing | null, b: Viewing | null) => a?.ownerId === b?.ownerId && a?.threadId === b?.threadId;

interface ThreadRow {
  threadId: string; title: string; archivedAt?: number; routineRunId?: string; openedBy?: unknown; closedBy?: unknown;
  shared?: boolean; sharedWith?: unknown[]; busy?: boolean; titleFromFirstMessage?: boolean;
}
interface Owner { id: string; threadId: string; messages: unknown[]; tasks?: ThreadRow[] }

const ownerOf = (state: AppState, ownerId: string): Owner | undefined =>
  [...state.bots, ...state.groups].find((owner) => owner.id === ownerId) as Owner | undefined;

const threadDraftId = (view: Viewing): string => threadKey(view.room, view.ownerId, view.threadId);

/** A thread this window made with "+ New thread" that nothing has been said in, nor typed for. */
function removable(state: AppState, view: Viewing): boolean {
  const owner = ownerOf(state, view.ownerId);
  const task = owner?.tasks?.find((candidate) => candidate.threadId === view.threadId);
  if (!owner || !task || !isUntitledTaskTitle(task.title) || task.titleFromFirstMessage) return false;
  if (task.routineRunId || task.openedBy || task.closedBy || task.archivedAt !== undefined || task.busy || task.shared || task.sharedWith?.length) return false;
  return owner.messages.length === 0 && composerDraftIsEmpty(threadDraftId(view));
}

export interface DraftThreadsHost {
  getState(): AppState;
  subscribe(listener: () => void): () => void;
  dispatch(action: Action): void;
}

/** Follows which thread is on screen. A thread made by "+ New thread" and left empty is deleted without a prompt, and
 * every thread remembers the one the person left to open it. */
export function createDraftThreads(host: DraftThreadsHost) {
  const drafts = new Set<string>();
  const sentFrom = new Set<string>();
  let last = host.getState();
  let lastView = viewing(last);

  const claim = (view: Viewing | null) => {
    if (view && created.delete(threadDraftId(view))) drafts.add(threadDraftId(view));
  };

  const stop = host.subscribe(() => {
    const state = host.getState();
    const view = viewing(state);
    if (!same(view, lastView)) {
      if (lastView && view && lastView.ownerId === view.ownerId) rememberCameFrom(view.threadId, lastView.threadId);
      if (lastView && drafts.delete(threadDraftId(lastView)) && removable(last, lastView) && !sentFrom.has(threadDraftId(lastView))) discard(lastView);
    }
    claim(view);
    last = state;
    lastView = view;
  });
  const onCreated = () => claim(viewing(host.getState()));
  claimers.add(onCreated);

  function discard(view: Viewing): void {
    const action: Action = view.room
      ? { type: "deleteGroupTask", groupId: view.ownerId, threadId: view.threadId, ifEmpty: true }
      : { type: "deleteTask", botId: view.ownerId, threadId: view.threadId, ifEmpty: true };
    queueMicrotask(() => host.dispatch(action));
  }

  return {
    /** Marks a thread that got a send, so it stays however the send ends. */
    track(action: Action): void {
      const room = action.type === "sendGroup";
      if (action.type !== "send" && !room) return;
      const ownerId = room ? action.groupId : action.botId;
      const threadId = action.threadId ?? ownerOf(host.getState(), ownerId)?.threadId;
      if (threadId) sentFrom.add(threadKey(room, ownerId, threadId));
    },
    dispose() { stop(); claimers.delete(onCreated); },
  };
}

type Dispatch = (action: Action) => void;
const installed = new WeakMap<object, { holder: { dispatch: Dispatch }; threads: ReturnType<typeof createDraftThreads> }>();

/** `dispatch` of a store, with empty "+ New thread" threads cleaned up as the person leaves them. */
export function withDraftThreads<D extends Dispatch>(dispatch: D, store: Omit<DraftThreadsHost, "dispatch">): D {
  let entry = installed.get(store);
  if (!entry) {
    const holder = { dispatch: dispatch as Dispatch };
    entry = { holder, threads: createDraftThreads({ getState: store.getState, subscribe: store.subscribe, dispatch: (action) => holder.dispatch(action) }) };
    installed.set(store, entry);
  }
  entry.holder.dispatch = dispatch;
  const { threads } = entry;
  return ((action: Action) => { threads.track(action); dispatch(action); }) as D;
}

import { composerDraftIsEmpty } from "@/lib/drafts";
import { isUntitledTaskTitle } from "@/lib/task-title";
import type { Action, AppState } from "./store";

const PENDING_MS = 60_000;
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
interface Owner { id: string; messages: unknown[]; tasks?: ThreadRow[] }

const ownerOf = (state: AppState, ownerId: string): Owner | undefined =>
  [...state.bots, ...state.groups].find((owner) => owner.id === ownerId) as Owner | undefined;

export const threadDraftId = (view: Viewing): string => `${view.room ? "group" : "bot"}:${view.ownerId}:${view.threadId}`;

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
  const pending = new Map<string, { at: number; known: Set<string> }>();
  const drafts = new Set<string>();
  let last = host.getState();
  let lastView = viewing(last);

  const stop = host.subscribe(() => {
    const state = host.getState();
    const view = viewing(state);
    if (!same(view, lastView)) {
      if (lastView && view && lastView.ownerId === view.ownerId) rememberCameFrom(view.threadId, lastView.threadId);
      if (lastView && drafts.delete(lastView.threadId) && removable(last, lastView)) discard(lastView);
      const made = pending.get(view?.ownerId ?? "");
      if (view && made && Date.now() - made.at < PENDING_MS && !made.known.has(view.threadId)) {
        pending.delete(view.ownerId);
        drafts.add(view.threadId);
      }
    }
    last = state;
    lastView = view;
  });

  function discard(view: Viewing): void {
    const action: Action = view.room
      ? { type: "deleteGroupTask", groupId: view.ownerId, threadId: view.threadId, ifEmpty: true }
      : { type: "deleteTask", botId: view.ownerId, threadId: view.threadId, ifEmpty: true };
    queueMicrotask(() => host.dispatch(action));
  }

  return {
    /** Marks a "+ New thread" click, so the thread it makes is told apart from one another window or a bot made. */
    track(action: Action): void {
      const ownerId = action.type === "newTask" && !action.continueFrom ? action.botId : action.type === "newGroupTask" ? action.groupId : null;
      if (ownerId) pending.set(ownerId, { at: Date.now(), known: new Set(ownerOf(host.getState(), ownerId)?.tasks?.map((task) => task.threadId)) });
    },
    dispose: stop,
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

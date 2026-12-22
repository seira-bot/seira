import { placeUnreadDivider } from "@/lib/unread-divider";
import { api } from "./api";
import { optimisticMessageId } from "./optimistic-send";
import { visibleMessages } from "./snapshot-navigation";
import type { Action, AppState, Message } from "./store";

export const MESSAGE_PAGE_SIZE = 200;
type OlderMessages = Extract<Action, { type: "olderMessages" }>;
type LoadOlderMessages = Extract<Action, { type: "loadOlderMessages" }>;
type LatestMessages = Extract<Action, { type: "latestMessages" }>;

export function activeConversationThreadId(state: Pick<AppState, "selectedId" | "bots" | "groups">): string | null {
  if (!state.selectedId) return null;
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  if (bot) return bot.threadId;
  const group = state.groups.find((candidate) => candidate.id === state.selectedId);
  return group?.threadId ?? null;
}

export function needsLatestPage(
  state: Pick<AppState, "bots" | "groups">,
  threadId: string,
  loadedThreads?: ReadonlySet<string>,
): boolean {
  const owner = [...state.bots, ...state.groups].find((candidate) => candidate.threadId === threadId);
  if (!owner || !owner.hasMore) return false;
  return loadedThreads ? !loadedThreads.has(threadId) : owner.messages.length === 0;
}

/** Reset the per-thread loaded tracker after a roster hydrate. */
export function resetLatestLoaded(loadedThreads: Set<string>, state: Pick<AppState, "bots" | "groups">): void {
  loadedThreads.clear();
  for (const owner of [...state.bots, ...state.groups]) {
    if (!owner.hasMore) loadedThreads.add(owner.threadId);
  }
}

/** Load a thread's latest page if it has not been fetched since the last roster hydrate. */
export function ensureLatestPage(
  state: AppState,
  inFlight: Set<string>,
  dispatch: (action: Action) => void,
  threadId: string | null = activeConversationThreadId(state),
  isAlive: () => boolean = () => true,
  loadedThreads?: Set<string>,
): Promise<void> {
  if (!threadId || !needsLatestPage(state, threadId, loadedThreads)) return Promise.resolve();
  return loadLatestPage(threadId, state, inFlight, dispatch, isAlive, loadedThreads);
}

/** Merge a fetched latest page without dropping or duplicating live frames that arrived while it was in flight. */
export function reduceLatestMessages(state: AppState, action: LatestMessages): AppState {
  if ((state.transcriptGeneration[action.threadId] ?? 0) !== action.generation) return state;
  const mergeOwner = <T extends { messages: Message[]; threadId: string; hasMore?: boolean; activeLeafId?: string | null }>(owner: T): T => {
    const pageIds = new Set(action.messages.map((message) => message.id));
    const pageSendIds = new Set(
      action.messages
        .map((message) => message.sendId)
        .filter((sendId): sendId is string => typeof sendId === "string"),
    );
    const newer = owner.messages.filter((message) => {
      if (pageIds.has(message.id)) return false;
      if (message.sendId && pageSendIds.has(message.sendId) && message.id === optimisticMessageId(message.sendId)) return false;
      return true;
    });
    const messages = [...action.messages, ...newer];
    let activeLeafId = action.activeLeafId ?? owner.activeLeafId;
    if (newer.length > 0) {
      if (owner.activeLeafId && newer.some((message) => message.id === owner.activeLeafId)) {
        activeLeafId = owner.activeLeafId;
      } else {
        for (const message of newer) {
          if ((message.parentId ?? null) === (activeLeafId ?? null)) activeLeafId = message.id;
        }
      }
    }
    return {
      ...owner,
      messages,
      hasMore: action.hasMore,
      ...(activeLeafId !== undefined ? { activeLeafId } : {}),
    };
  };
  const bots = state.bots.map((bot) => (bot.threadId === action.threadId ? mergeOwner(bot) : bot));
  const groups = state.groups.map((group) => (group.threadId === action.threadId ? mergeOwner(group) : group));
  const owner = [...bots, ...groups].find((candidate) => candidate.threadId === action.threadId);
  const unreadDivider = placeUnreadDivider(state.unreadDivider, action.threadId, owner ? visibleMessages(owner) : [], action.hasMore);
  return { ...state, bots, groups, unreadDivider };
}

export function loadLatestPage(
  threadId: string,
  current: AppState,
  inFlight: Set<string>,
  dispatch: (action: Action) => void,
  isAlive: () => boolean = () => true,
  loadedThreads?: Set<string>,
): Promise<void> {
  if (inFlight.has(threadId)) return Promise.resolve();
  inFlight.add(threadId);
  const generation = current.transcriptGeneration[threadId] ?? 0;
  return api<{ messages?: Message[]; hasMore?: boolean; activeLeafId?: string | null }>(
    `/api/threads/${encodeURIComponent(threadId)}/messages?limit=${MESSAGE_PAGE_SIZE}`,
  ).then((page) => {
    if (!isAlive() || !Array.isArray(page.messages)) return;
    loadedThreads?.add(threadId);
    dispatch({
      type: "latestMessages",
      threadId,
      generation,
      messages: page.messages,
      hasMore: Boolean(page.hasMore),
      activeLeafId: page.activeLeafId,
    });
  }).catch(() => {
    // Leave the thread unloaded so re-selecting or reconnecting retries the page read.
  }).finally(() => {
    inFlight.delete(threadId);
  });
}

export function reduceOlderMessages(state: AppState, action: OlderMessages): AppState {
  const { [action.threadId]: _done, ...loadingOlder } = state.loadingOlder;
  if ((state.transcriptGeneration[action.threadId] ?? 0) !== action.generation) return { ...state, loadingOlder };
  const prepend = <T extends { messages: Message[]; threadId: string; hasMore?: boolean }>(owner: T): T => {
    const held = new Set(owner.messages.map((message) => message.id));
    return {
      ...owner,
      messages: [...action.messages.filter((message) => !held.has(message.id)), ...owner.messages],
      hasMore: action.hasMore,
    };
  };
  const bots = state.bots.map((bot) => (bot.threadId === action.threadId ? prepend(bot) : bot));
  const groups = state.groups.map((group) => (group.threadId === action.threadId ? prepend(group) : group));
  const owner = [...bots, ...groups].find((candidate) => candidate.threadId === action.threadId);
  const unreadDivider = placeUnreadDivider(state.unreadDivider, action.threadId, owner ? visibleMessages(owner) : [], action.hasMore);
  return { ...state, loadingOlder, bots, groups, unreadDivider };
}

export function loadOlderPage(action: LoadOlderMessages, current: AppState, inFlight: Set<string>,
  dispatch: (action: Action) => void, showError: (error: unknown) => void): void {
  if (inFlight.has(action.threadId)) return;
  inFlight.add(action.threadId);
  const owner = [...current.bots, ...current.groups].find((candidate) => candidate.threadId === action.threadId);
  const before = owner?.messages[0]?.id;
  const generation = current.transcriptGeneration[action.threadId] ?? 0;
  if (!before) {
    inFlight.delete(action.threadId);
    dispatch({ type: "olderMessages", threadId: action.threadId, generation, messages: [], hasMore: false });
    return;
  }
  void api<{ messages: Message[]; hasMore?: boolean }>(
    `/api/threads/${action.threadId}/messages?limit=${MESSAGE_PAGE_SIZE}&before=${encodeURIComponent(before)}`,
  ).finally(() => inFlight.delete(action.threadId)).then((page) => dispatch({
    type: "olderMessages", threadId: action.threadId, generation, messages: page.messages ?? [], hasMore: Boolean(page.hasMore),
  })).catch((error) => {
    dispatch({ type: "olderMessages", threadId: action.threadId, generation, messages: [], hasMore: true });
    showError(error);
  });
}

export async function loadFullThread(threadId: string): Promise<{ messages: Message[]; activeLeafId: string | null }> {
  const messages: Message[] = [];
  let before: string | undefined;
  let activeLeafId: string | null = null;
  for (;;) {
    const page = await api<{ messages: Message[]; hasMore?: boolean; activeLeafId: string | null }>(
      `/api/threads/${threadId}/messages?limit=${MESSAGE_PAGE_SIZE}${before ? `&before=${encodeURIComponent(before)}` : ""}`,
    );
    messages.unshift(...page.messages);
    activeLeafId = page.activeLeafId;
    if (!page.hasMore || !page.messages.length) break;
    before = page.messages[0]!.id;
  }
  return { messages, activeLeafId };
}

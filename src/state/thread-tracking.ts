import { useCallback, useMemo, useState, useSyncExternalStore } from "react";

import { useCanWriteIn } from "@/lib/cloud-guest";
import { canWriteRoomThreads } from "@/lib/room-threads";
import { api } from "./api";
import type { Action, Bot, Group, Message, Task } from "./store";
import { onTeamChats, teamChats } from "./team-chats";

type Owner = Bot | Group;
type TrackRecord = Pick<Task, "threadId" | "title"> & Partial<Pick<Task, "tracked" | "closedBy" | "sharedChat" | "sharedWith">>;

const recordOf = (owner: Owner | undefined, threadId: string): TrackRecord | undefined =>
  (owner?.tasks as readonly TrackRecord[] | undefined)?.find((task) => task.threadId === threadId);

/** Whether to offer this person the changes of a thread's mark. The server decides again on each request. On a team, a
 * Member changes only the threads they started. */
function useMayTrack(owner: Owner | undefined, record: TrackRecord | undefined, threadId: string, bots: readonly Bot[]): boolean {
  const room = owner && "memberIds" in owner;
  const canWrite = useCanWriteIn(threadId, room ? undefined : owner?.yourAccess);
  const team = useSyncExternalStore(onTeamChats, teamChats, teamChats);
  if (!owner || !record || canWrite !== true || (room && !canWriteRoomThreads(owner, bots))) return false;
  if (!team) return true;
  return team.opened !== undefined && (!team.member || team.opened.includes(threadId) || record.sharedWith?.byYou === true);
}

export interface TrackAction {
  tracked: boolean;
  pending: boolean;
  /** Track this or Don't track. Resolves to false when the server refused; the person has then seen why. */
  toggle: () => Promise<boolean>;
}

/** Track this or Don't track for one thread; null for a person who may not change it. */
export function useTrackAction(owner: Owner | undefined, threadId: string, bots: readonly Bot[], dispatch: (action: Action) => void): TrackAction | null {
  const record = recordOf(owner, threadId);
  const allowed = useMayTrack(owner, record, threadId, bots);
  const tracked = record?.tracked === true;
  const [pending, setPending] = useState(false);
  const toggle = useCallback(async () => {
    setPending(true);
    const done = await post(threadId, tracked ? "untrack" : "track", undefined, dispatch);
    setPending(false);
    return done;
  }, [threadId, tracked, dispatch]);
  return useMemo(() => (allowed ? { tracked, pending, toggle } : null), [allowed, tracked, pending, toggle]);
}

export const renameTracked = (threadId: string, title: string, dispatch: (action: Action) => void): Promise<boolean> =>
  post(threadId, "rename", { title }, dispatch);

async function post(threadId: string, action: "track" | "untrack" | "rename", body: unknown, dispatch: (action: Action) => void): Promise<boolean> {
  try {
    await api(`/api/threads/${threadId}/${action}`, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return true;
  } catch (error) {
    dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/** What the tracking lines of one open thread draw: the thread's record, and the one line that shows it. */
export interface TrackingView {
  threadId: string;
  title: string;
  tracked: boolean;
  done: boolean;
  /** The newest tracking line. An older one, or one that came with a chat moved here, only keeps its words. */
  lineId?: string;
  /** The bot's last answer. */
  resultId?: string;
  action: TrackAction | null;
  mayRename: boolean;
}

/** `messages` is the visible branch as far as it is loaded, so it always holds the newest line when it holds one. */
export function useTrackingView(owner: Owner, threadId: string, messages: readonly Message[], busy: boolean, bots: readonly Bot[], dispatch: (action: Action) => void): TrackingView {
  const action = useTrackAction(owner, threadId, bots, dispatch);
  const record = recordOf(owner, threadId);
  const tracked = record?.tracked === true;
  const title = record?.title ?? "";
  const done = tracked && Boolean(record?.closedBy) && !busy;
  const mayRename = action !== null && record?.sharedChat !== true;
  const lineId = useMemo(() => messages.findLast((message) => message.tracking)?.id, [messages]);
  const resultId = useMemo(() => done ? messages.findLast((message) => message.role === "bot" && message.kind === "text" && Boolean(message.text?.trim() || message.attachments?.length || message.publishedPage))?.id : undefined, [messages, done]);
  return useMemo(() => ({ threadId, title, tracked, done, lineId, resultId, action, mayRename }), [threadId, title, tracked, done, lineId, resultId, action, mayRename]);
}

import { useCallback, useMemo } from "react";
import type { Action, Group, Message } from "@/state/store";
import { isCancelledTranscriptRow } from "../../shared/client-cancel";
import { roomRetryRequest } from "./room-retry";

/** Retry for a stopped turn: only on the room's newest row, and only while the room is idle. */
export function useRoomRetry(group: Pick<Group, "id" | "threadId">, transcript: readonly Message[], busy: boolean, dispatch: (action: Action) => void): (message: Message) => (() => void) | undefined {
  const newestIndex = transcript.findLastIndex((message) => message.kind !== "digest" && message.kind !== "compaction");
  const request = useMemo(() => {
    const newest = transcript[newestIndex];
    return newest && isCancelledTranscriptRow(newest) ? roomRetryRequest(transcript, newestIndex) : null;
  }, [transcript, newestIndex]);
  const retry = useCallback(() => {
    if (!request || busy) return;
    const { messageId: _answered, ...send } = request;
    dispatch({ type: "sendGroup", groupId: group.id, threadId: group.threadId, ...send });
  }, [dispatch, group.id, group.threadId, request, busy]);
  const newestId = transcript[newestIndex]?.id;
  return (message) => message.id === newestId && request && !busy ? retry : undefined;
}

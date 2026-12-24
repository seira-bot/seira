import { useEffect, useState } from "react";
import { postNotificationRead } from "@/components/inbox/inbox-events";
import { loadThroughMessage } from "@/lib/focus-message";
import type { Action, Group } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";

/** Loads older messages of the room until the thread's first message is here. Answers whether it is still looking. */
export function useThreadRootLoaded(group: Pick<Group, "threadId" | "messages" | "hasMore">, rootId: string, found: boolean, dispatch: (action: Action) => void): boolean {
  const [failed, setFailed] = useState(false);
  const { threadId, messages } = group;
  const generation = useStoreSelector((state) => state.transcriptGeneration[threadId] ?? 0);
  const oldest = messages[0]?.id;
  const looking = !found && group.hasMore === true && oldest !== undefined && !failed;
  useEffect(() => {
    if (!looking || oldest === undefined) return;
    let current = true;
    loadThroughMessage({ threadId, messages: [{ id: oldest }], hasMore: true }, rootId, generation, (action) => { if (current) dispatch(action); })
      .catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [looking, threadId, rootId, generation, oldest, dispatch]);
  return looking;
}

/** A person who has the thread open and the app in front has read what was sent to them about it. */
export function useThreadRepliesRead(threadId: string, rootId: string, dispatch: (action: Action) => void): void {
  const notifications = useStoreSelector((state) => state.notifications);
  useEffect(() => {
    const read = () => {
      if (!document.hasFocus()) return;
      for (const entry of notifications) {
        if (entry.read || entry.kind !== "thread-reply" || entry.threadId !== threadId || entry.threadRootId !== rootId) continue;
        dispatch({ type: "notificationRead", id: entry.id });
        void postNotificationRead(`/api/notifications/${entry.id}/read`, dispatch);
      }
    };
    read();
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, [notifications, threadId, rootId, dispatch]);
}

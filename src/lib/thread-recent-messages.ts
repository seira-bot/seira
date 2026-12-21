import { useEffect, useState } from "react";

import { threadRecency } from "@/components/SidebarThreadRow";
import { api, type Message } from "@/state/store";
import { visibleMessages } from "@/state/snapshot-navigation";

const LAST_LINE_PAGE = 8;
const MAX_CACHED = 200;

type Page = { messages?: Message[]; activeLeafId?: string | null };
type ThreadKey = { threadId: string; updatedAt?: number; createdAt?: number };
const fetched = new Map<string, Message[]>();
const asked = new Set<string>();

const lineKey = (task: ThreadKey) => `${task.threadId}@${threadRecency(task)}`;

/** The newest messages of a thread that is not on screen, when they were fetched since its last change. */
export function cachedRecentMessages(task: ThreadKey): Message[] | undefined {
  return fetched.get(lineKey(task));
}

/** Each listed thread's newest messages: the open one from the chat, the rest fetched once per change. */
export function useRecentMessages(openThreadId: string, open: readonly Message[], threads: readonly ThreadKey[]): (threadId: string) => Message[] | undefined {
  const [, settle] = useState(0);
  const wanted = threads.filter((task) => task.threadId !== openThreadId).map(lineKey);
  const missing = wanted.filter((key) => !fetched.has(key) && !asked.has(key)).join(",");
  useEffect(() => {
    if (!missing) return;
    for (const key of missing.split(",")) {
      asked.add(key);
      const threadId = key.slice(0, key.lastIndexOf("@"));
      void api<Page>(`/api/threads/${encodeURIComponent(threadId)}/messages?limit=${LAST_LINE_PAGE}`, { background: true })
        .then((page) => {
          fetched.set(key, visibleMessages({ messages: page.messages ?? [], activeLeafId: page.activeLeafId ?? undefined }));
          if (fetched.size > MAX_CACHED) fetched.delete(fetched.keys().next().value!);
          settle((count) => count + 1);
        })
        .catch(() => {})
        .finally(() => asked.delete(key));
    }
  }, [missing]);
  const byThread = new Map(threads.map((task) => [task.threadId, lineKey(task)]));
  return (threadId) => threadId === openThreadId ? open as Message[] : fetched.get(byThread.get(threadId) ?? "");
}

/** Tests only. */
export function forgetRecentMessages(): void {
  fetched.clear();
  asked.clear();
}

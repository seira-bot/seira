import { useEffect, useState } from "react";
import type { AppState, ThreadTarget } from "@/state/store";

const RECENT_KEY = "seira-inbox-recent-threads";
const RECENT_LIMIT = 10;

function readRecent(): ThreadTarget[] {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(RECENT_KEY) ?? "[]");
    if (!Array.isArray(stored)) return [];
    return stored.filter((item): item is ThreadTarget =>
      item && typeof item.botId === "string" && typeof item.threadId === "string").slice(0, RECENT_LIMIT);
  } catch {
    return [];
  }
}

export function threadForInbox(state: AppState, target: ThreadTarget) {
  const owner = state.groups.find((group) => group.id === target.botId) ??
    state.bots.find((bot) => bot.id === target.botId && !bot.hidden);
  if (!owner) return null;
  const task = owner.tasks?.find((entry) => entry.threadId === target.threadId);
  return task || owner.threadId === target.threadId ? { owner, task } : null;
}

export function useInboxRecentThreads(state: AppState): ThreadTarget[] {
  const [recent, setRecent] = useState(readRecent);
  const owner = state.groups.find((group) => group.id === state.selectedId) ??
    state.bots.find((bot) => bot.id === state.selectedId && !bot.hidden);
  const threadId = state.hydrated && state.activeView === "chat" && owner && !("switchingTo" in owner && owner.switchingTo)
    ? owner.threadId : undefined;
  const ownerId = owner?.id;

  useEffect(() => {
    if (!threadId || !ownerId) return;
    setRecent((previous) => {
      const same = (item: ThreadTarget) => item.botId === ownerId && item.threadId === threadId;
      if (previous[0] && same(previous[0])) return previous;
      return [{ botId: ownerId, threadId }, ...previous.filter((item) => !same(item))].slice(0, RECENT_LIMIT);
    });
  }, [ownerId, threadId]);
  useEffect(() => {
    try {
      sessionStorage.setItem(RECENT_KEY, JSON.stringify(recent));
    } catch {}
  }, [recent]);
  return recent;
}

// The chats Spending lists by what they used: each named as the sidebar names it, with the bot or room it opens on.
import { isTrashed } from "./thread-trash.ts";
import type { UsageChat, UsageGroup } from "./usage-ledger.ts";
import { clipTitle } from "./usage-trace/service.ts";

type Owner = { id: string; name: string; threadId: string; tasks?: readonly { threadId: string; title?: string; trashedAt?: number }[] };

export interface UsageChatStore {
  bots: readonly (Owner & { hidden?: boolean })[];
  groups: readonly Owner[];
}

function chatOf(owner: Owner, threadId: string): UsageChat | null {
  const task = owner.tasks?.find((candidate) => candidate.threadId === threadId);
  if (task && isTrashed(task)) return null;
  if (!task && owner.threadId !== threadId) return null;
  return { ownerId: owner.id, ownerName: owner.name, title: clipTitle(task?.title || owner.name) };
}

/** A chat's name and owner; null for a chat in the Trash, a deleted one, or one of a hidden bot. */
export function usageChat(store: UsageChatStore, threadId: string): UsageChat | null {
  if (!threadId) return null;
  for (const group of store.groups) {
    const chat = chatOf(group, threadId);
    if (chat) return chat;
  }
  for (const bot of store.bots) {
    if (bot.hidden) continue;
    const chat = chatOf(bot, threadId);
    if (chat) return chat;
  }
  return null;
}

/** Names the `groupBy=thread` groups this viewer may open; the rest keep the bot that ran them as their label. */
export function nameChats(groups: readonly UsageGroup[], chat: (threadId: string) => UsageChat | null, canSee: (threadId: string) => boolean): UsageGroup[] {
  return groups.map((group) => {
    const threadId = group.key.slice("thread:".length);
    const named = threadId && canSee(threadId) ? chat(threadId) : null;
    return named ? { ...group, chat: named } : group;
  });
}

import type { Bot, Group } from "@/state/store";
import { localizedTaskTitle } from "@/lib/task-title";

export interface PaletteThread {
  owner: { kind: "bot"; bot: Bot } | { kind: "room"; group: Group };
  ownerName: string;
  threadId: string;
  title: string;
  at: number;
  unread: boolean;
  waiting: boolean;
  archived: boolean;
}

const MATCH_LIMIT = 8;
const RECENT_LIMIT = 5;

/** Every thread of the bots and rooms the palette lists, newest first. A routine's run is the routine's, not a chat's. */
export function paletteThreads(bots: readonly Bot[], groups: readonly Group[]): PaletteThread[] {
  const threads: PaletteThread[] = [];
  for (const bot of bots) {
    for (const task of bot.tasks ?? []) {
      if (task.routineRunId) continue;
      threads.push({
        owner: { kind: "bot", bot }, ownerName: bot.name, threadId: task.threadId, title: localizedTaskTitle(task.title),
        at: task.updatedAt ?? task.createdAt, unread: Boolean(task.unread), waiting: task.activity === "waiting-on-you", archived: task.archivedAt !== undefined,
      });
    }
  }
  for (const group of groups) {
    for (const task of group.tasks ?? []) {
      threads.push({
        owner: { kind: "room", group }, ownerName: group.name, threadId: task.threadId, title: localizedTaskTitle(task.title),
        at: task.updatedAt ?? task.createdAt, unread: Boolean(task.unread), waiting: task.activity === "waiting-on-you", archived: task.archivedAt !== undefined,
      });
    }
  }
  return threads.sort((a, b) => b.at - a.at);
}

/** Titles that start with the query, then titles that contain it; newest first within each. */
export function threadsMatching(threads: readonly PaletteThread[], query: string): PaletteThread[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const prefix: PaletteThread[] = [];
  const substring: PaletteThread[] = [];
  for (const thread of threads) {
    const title = thread.title.toLowerCase();
    if (title.startsWith(q)) prefix.push(thread);
    else if (title.includes(q)) substring.push(thread);
  }
  return [...prefix, ...substring].slice(0, MATCH_LIMIT);
}

/** The threads to go back to: the newest open ones, without the one on screen. */
export function recentThreads(threads: readonly PaletteThread[], onScreen: string | null): PaletteThread[] {
  return threads.filter((thread) => !thread.archived && thread.threadId !== onScreen).slice(0, RECENT_LIMIT);
}

/** Titles that more than one of these threads carries: their rows need the full date to tell them apart. */
export function sharedTitles(threads: readonly PaletteThread[]): Set<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const thread of threads) {
    if (seen.has(thread.title)) shared.add(thread.title);
    seen.add(thread.title);
  }
  return shared;
}

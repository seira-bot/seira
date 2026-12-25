import type { Store } from "../store.ts";

/** Gives the bot `count` idle threads and counts every read of a thread's id: one per thread looked at, by any search of the list. */
export function manyThreads(store: Store, botId: string, count: number): { lookups(): number } {
  const bot = store.bot(botId)!;
  const [first] = bot.tasks!;
  let lookups = 0;
  bot.tasks = Array.from({ length: count }, (_, index) => {
    const threadId = index === 0 ? first!.threadId : `thread-${index}`;
    return Object.defineProperty({ ...first!, threadId }, "threadId", { enumerable: true, get: () => { lookups += 1; return threadId; } });
  });
  return { lookups: () => lookups };
}

// Which conversations may have used Command Code before Seira kept their account. Read once, at the first start that does.
import { pruneCommandCodeAccounts, trackCommandCodeAccounts, type TrackedConversation } from "./drivers/acp/command-code-accounts.ts";
import { isFreshStart } from "./fresh-start.ts";
import type { Store } from "./store.ts";
import { readUsage } from "./usage-ledger.ts";

type HistoryStore = Pick<Store, "bots" | "groups" | "storedMessages">;

/** Usage rows name every finished turn's instance. A turn that never finished, or rows that were deleted, leave the
 * conversation's own state, and last the AI its bots have now. A deleted conversation has its rows only, and a routine's
 * report or a workflow's output can outlive it. */
export function* commandCodeHistory(store: HistoryStore, dataDir: string, instanceIds: readonly string[]): Iterable<TrackedConversation> {
  const ran = new Set(readUsage(dataDir, { from: new Date("2025-01-01"), to: new Date() })
    .filter((row) => row.threadId && instanceIds.includes(row.instanceId)).map((row) => `${row.instanceId}/${row.threadId}`));
  const seen = new Set<string>();
  const using = (threadId: string, uses: (instanceId: string) => boolean): TrackedConversation[] => {
    seen.add(threadId);
    const used = instanceIds.filter((instanceId) => ran.has(`${instanceId}/${threadId}`) || uses(instanceId));
    if (!used.length) return [];
    const messages = store.storedMessages(threadId);
    return messages.length || used.some((instanceId) => ran.has(`${instanceId}/${threadId}`)) ? [{ threadId, instanceIds: used, parts: messages.filter(isFreshStart).map((message) => message.id) }] : [];
  };
  for (const bot of store.bots) {
    for (const task of bot.tasks ?? []) {
      yield* using(task.threadId, (id) => id in (task.resumeCursors ?? {}) || id in (task.handedMessages ?? {}) || task.lastInstanceId === id
        // A line another conversation wrote here leaves a mark in place of the AI (server/index.ts).
        || ((task.lastInstanceId === undefined || task.lastInstanceId.startsWith("__seira_external_context__:")) && (task.modelSelection ?? bot.modelSelection).instanceId === id));
    }
  }
  const selected = new Map(store.bots.map((bot) => [bot.id, bot.modelSelection.instanceId]));
  for (const group of store.groups) {
    const threads = new Set([group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]);
    for (const threadId of threads) yield* using(threadId, (id) => group.memberIds.some((member) => selected.get(member) === id));
  }
  for (const key of ran) {
    const at = key.indexOf("/"), threadId = key.slice(at + 1);
    if (!seen.has(threadId)) yield { threadId, instanceIds: [key.slice(0, at)], parts: [] };
  }
}

export function trackCommandCodeHistory(store: HistoryStore, dataDir: string, configs: Readonly<Record<string, { driver?: string }>>): void {
  trackCommandCodeAccounts(() => commandCodeHistory(store, dataDir, Object.keys(configs).filter((id) => configs[id].driver === "commandCodeAgent")));
}

/** Called once at start, before any turn. A deleted conversation's text can live on in a routine's report or a workflow's
 * output, so its account goes only when no run names it either; while the runs cannot be read, every account stays. */
export function pruneCommandCodeHistory(store: HistoryStore, runs: { threadsOfRuns(): ReadonlySet<string> | null }): void {
  pruneCommandCodeAccounts(() => {
    const ran = runs.threadsOfRuns();
    if (!ran) return null;
    const stored = new Set([...store.bots, ...store.groups].flatMap((owner) => [owner.threadId, ...(owner.tasks ?? []).map((task) => task.threadId)]));
    return (threadId) => stored.has(threadId) || ran.has(threadId) || store.storedMessages(threadId).length > 0;
  });
}

// Which of a bot's threads hold a slot, whether the bot has one free, and whether it can take a routine's or a webhook's work now.
import { admit } from "../admission.ts";
import { botThreadsHost, maxConcurrentBotThreads, maxConcurrentChildThreads } from "../bot-thread-limits.ts";
import type { AppConfig } from "../config.ts";
import type { Store, TaskRecord } from "../store.ts";

export interface ThreadCapacityDeps {
  store: Pick<Store, "bot" | "tasks">;
  cfg: Pick<AppConfig, "threads">;
  /** Each thread's direct turn dispatch claim. It holds the slot after an early completion clears the thread's busy flag. */
  claims: ReadonlyMap<string, unknown>;
  /** Each thread's latest direct request. */
  requests: ReadonlyMap<string, { kind?: string }>;
  /** A burst runs this thread in its own lane, outside the bot's limit. */
  laneOwned(threadId: string): boolean;
  mainThread(botId: string): string | undefined;
  /** The plan runs one thread per bot; a hand-off then takes no slot from the person. */
  starter(): boolean;
  groupTurn(botId: string): boolean;
}

export function createThreadCapacity(deps: ThreadCapacityDeps) {
  const { store } = deps;

  const taskBusy = (task: Pick<TaskRecord, "threadId" | "busy">): boolean => task.busy === true || deps.claims.has(task.threadId);

  function botAtThreadCapacity(botId: string, personThreadId?: string, startedByABot = false): boolean {
    // The person's main chat is never at capacity.
    if (personThreadId && (deps.laneOwned(personThreadId) || personThreadId === deps.mainThread(botId))) return false;
    const starter = deps.starter();
    const limit = (startedByABot ? maxConcurrentChildThreads : maxConcurrentBotThreads)(deps.cfg, botThreadsHost(starter));
    const holdsSlot = (task: TaskRecord) => taskBusy(task) && !deps.laneOwned(task.threadId) &&
      (startedByABot || !starter || deps.requests.get(task.threadId)?.kind !== "handoff");
    let held = 0;
    for (const task of store.tasks(botId)) if (holdsSlot(task) && ++held >= limit) return true;
    return false;
  }

  /** A stand-in takes no automation here: its bot lives in another place. */
  function botMissing(botId: string): boolean {
    const bot = store.bot(botId);
    return !bot || Boolean(bot.home);
  }

  function unattendedDispatchState(botId: string): "ready" | "busy" | "missing" {
    if (botMissing(botId)) return "missing";
    const decision = admit("unattended", {}, { atCapacity: botAtThreadCapacity(botId), groupTurn: deps.groupTurn(botId) });
    return decision.action === "refuse" ? "busy" : "ready";
  }

  return { taskBusy, botAtThreadCapacity, botMissing, unattendedDispatchState };
}

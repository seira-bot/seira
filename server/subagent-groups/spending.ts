import type { ProviderAdapter, RuntimeEvent } from "../contracts.ts";
import type { TaskRun } from "./scheduler.ts";

export interface CountedTurn {
  turnId: string;
  startedAt: number;
  endedAt: number;
  status: "ok" | "error" | "interrupted";
  reason?: string;
  /** Null when the engine reported none. */
  tokens: { input: number; output: number; cachedInput?: number } | null;
  /** As the engine reported it. */
  costUsd: number | null;
}

export interface TaskSpending {
  /** Asked right before every start: only the answer to it can count what the turn then uses. `text`: why the task may not
   * start. Security invariant: limits that cannot be read keep it from starting. */
  start(run: Pick<TaskRun, "chat" | "approvedBy" | "task">): { ok: true; count(turn: CountedTurn): void } | { ok: false; text: string };
  /** Asked right before a message goes into a turn that runs: whether a limit is reached, or cannot be read. */
  reached(chat: TaskRun["chat"]): boolean;
}

type Tokens = NonNullable<CountedTurn["tokens"]>;

/** Counts what a thread's turn used as soon as it ends, also when it failed or was stopped. An engine that ends without a
 * word of the turn's total, as a stopped one does, is counted by its last reports. `close` counts what is left. */
export function countTurns(adapter: ProviderAdapter, threadId: string, signal: AbortSignal, count: (turn: CountedTurn) => void, now: () => number = Date.now): { close(): void } {
  let startedAt = now();
  /** Reports of one model call carry its id and repeat; one without an id is the total so far. */
  let calls = new Map<string, Tokens>(), total: Tokens | null = null;

  function reported(): Tokens | null {
    if (!calls.size) return total;
    const all = [...calls.values()], cached = all.flatMap(({ cachedInput }) => cachedInput ?? []);
    const sum = (values: number[]) => values.reduce((one, other) => one + other, 0);
    return { input: sum(all.map(({ input }) => input)), output: sum(all.map(({ output }) => output)), ...(cached.length ? { cachedInput: sum(cached) } : {}) };
  }

  function end(turnId: string, ended: Pick<CountedTurn, "status" | "reason" | "costUsd">, tokens: Tokens | null): void {
    const endedAt = now();
    count({ turnId, startedAt, endedAt, ...ended, tokens });
    startedAt = endedAt;
    calls = new Map();
    total = null;
  }

  function hear(event: RuntimeEvent): void {
    if (event.threadId !== threadId) return;
    if (event.type === "thread.token-usage.updated") {
      const { output, cachedInput, itemId } = event;
      // Claude leaves what a call wrote to the cache out of its input, and in the size of its prompt.
      const input = itemId ? Math.max(event.input, event.contextTokens ?? 0) : event.input;
      // Some engines report only how full the model's window is.
      if (input <= 0 && output <= 0) return;
      const said: Tokens = { input, output, ...(cachedInput !== undefined ? { cachedInput } : {}) };
      if (itemId) calls.set(itemId, { ...said, output: Math.max(output, calls.get(itemId)?.output ?? 0) });
      else total = said;
    } else if (event.type === "turn.completed") {
      const status = signal.aborted ? "interrupted" : event.ok ? "ok" : "error";
      end(event.turnId ?? threadId, { status, ...(event.stopReason ? { reason: event.stopReason } : {}), costUsd: event.cost ?? null }, event.usage ?? reported());
    }
  }

  const stop = adapter.onEvent(hear);
  return {
    close() {
      stop();
      const left = reported();
      if (left) end(threadId, { status: signal.aborted ? "interrupted" : "error", costUsd: null }, left);
    },
  };
}

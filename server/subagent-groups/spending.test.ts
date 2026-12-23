import { expect, it } from "vitest";

import type { ProviderAdapter, RuntimeEvent, RuntimeEventListener } from "../contracts.ts";
import { claudeCallUsage } from "../drivers/claude-billing.ts";
import { countTurns, type CountedTurn } from "./spending.ts";

function counted(play: (say: (event: Partial<RuntimeEvent> & { type: RuntimeEvent["type"] }) => void, abort: () => void) => void, close = true) {
  const listeners = new Set<RuntimeEventListener>(), turns: CountedTurn[] = [], abort = new AbortController();
  const adapter = { onEvent: (listener: RuntimeEventListener) => { listeners.add(listener); return () => listeners.delete(listener); } } as unknown as ProviderAdapter;
  let clock = 0;
  const counting = countTurns(adapter, "task", abort.signal, (turn) => { turns.push(turn); }, () => ++clock);
  play((event) => { for (const listener of listeners) listener({ eventId: "e", provider: "claudeAgent", threadId: "task", turnId: "t", createdAt: "", ...event } as RuntimeEvent); }, () => abort.abort());
  if (close) counting.close();
  return turns.map(({ status, tokens, costUsd }) => ({ status, tokens, costUsd }));
}

it("takes the total that the engine reports at the end, once", () => {
  expect(counted((say) => {
    say({ type: "thread.token-usage.updated", itemId: "one", input: 5, output: 5 });
    say({ type: "turn.completed", ok: true, cost: 0.2, usage: { input: 100, output: 20, cachedInput: 60 } });
  })).toEqual([{ status: "ok", tokens: { input: 100, output: 20, cachedInput: 60 }, costUsd: 0.2 }]);
});

it("adds up the calls of a stopped turn, each by its last report", () => {
  expect(counted((say, abort) => {
    say({ type: "thread.token-usage.updated", itemId: "one", input: 100, output: 1, cachedInput: 40 });
    say({ type: "thread.token-usage.updated", itemId: "one", input: 100, output: 30, cachedInput: 40 });
    say({ type: "thread.token-usage.updated", itemId: "one", input: 100, output: 1, cachedInput: 40 });
    say({ type: "thread.token-usage.updated", itemId: "two", input: 200, output: 7 });
    abort();
    say({ type: "turn.completed", ok: false, stopReason: "interrupted", cost: null });
  })).toEqual([{ status: "interrupted", tokens: { input: 300, output: 37, cachedInput: 40 }, costUsd: null }]);
});

it("counts what Claude wrote to its cache in a stopped turn, though its report leaves that out of the input", () => {
  const session = {};
  const stream = (id: string, usage: Record<string, number>, output: number) => {
    claudeCallUsage(session, { type: "message_start", message: { id, usage } });
    return claudeCallUsage(session, { type: "message_delta", usage: { output_tokens: output } })!;
  };
  expect(counted((say, abort) => {
    say(stream("one", { input_tokens: 3, cache_creation_input_tokens: 20_000, cache_read_input_tokens: 0, output_tokens: 1 }, 50));
    say(stream("two", { input_tokens: 5, cache_creation_input_tokens: 400, cache_read_input_tokens: 20_000, output_tokens: 1 }, 70));
    say(stream("three", { input_tokens: 0, cache_creation_input_tokens: 900, cache_read_input_tokens: 0, output_tokens: 0 }, 0));
    abort();
    say({ type: "turn.completed", ok: false, stopReason: "interrupted", cost: null });
  })).toEqual([{ status: "interrupted", tokens: { input: 20_003 + 20_405 + 900, output: 120, cachedInput: 20_000 }, costUsd: null }]);
});

it("takes the last running total, and no report of the window alone", () => {
  expect(counted((say) => {
    say({ type: "thread.token-usage.updated", input: 100, output: 10 });
    say({ type: "thread.token-usage.updated", input: 250, output: 20 });
    say({ type: "thread.token-usage.updated", input: 0, output: 0, contextTokens: 900 });
    say({ type: "turn.completed", ok: false });
  })).toEqual([{ status: "error", tokens: { input: 250, output: 20 }, costUsd: null }]);
});

it("counts a turn at its end, and one whose end never came when nothing of it runs any more", () => {
  const cut = (say: Parameters<Parameters<typeof counted>[0]>[0]) => say({ type: "thread.token-usage.updated", input: 9, output: 1 });
  expect(counted(cut, false)).toEqual([]);
  expect(counted(cut)).toEqual([{ status: "error", tokens: { input: 9, output: 1 }, costUsd: null }]);
  expect(counted((say) => say({ type: "turn.completed", ok: true, cost: 0.1 }), false)).toEqual([{ status: "ok", tokens: null, costUsd: 0.1 }]);
});

it("counts nothing of a turn that never began, or of another thread", () => {
  expect(counted(() => {})).toEqual([]);
  expect(counted((say) => {
    say({ type: "thread.token-usage.updated", threadId: "chat", input: 9, output: 1 });
    say({ type: "turn.completed", threadId: "chat", ok: true, cost: 1 });
  })).toEqual([]);
});

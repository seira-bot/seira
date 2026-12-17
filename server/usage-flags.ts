// Flags wasteful runs by the fixed rules of shared/usage-flags.ts, from the usage ledger alone: no AI reads anything.
import { FLAG_RULES, type UsageFlag } from "../shared/usage-flags.ts";
import type { TraceRootSummary } from "../shared/usage-trace.ts";
import { subtree, type TurnNode } from "./usage-trace/build.ts";

export interface RunFacts {
  botId: string;
  startedAt: number;
  running: boolean;
  timed: boolean;
  durationMs: number;
  tokens: number;
  input: number;
  cachedInput: number;
  /** Every turn reported all its token fields, so a cache share of 0 is real. */
  complete: boolean;
  tools: number;
  toolErrors: number;
  endedWithError: boolean;
  /** The fullest any turn of the run got, as a share of its model's context window. */
  contextShare: number | null;
}

/** A bot's median run, or null for a measure it has too few runs of. */
export interface BotUsual {
  durationMs: number | null;
  tokens: number | null;
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export function runFacts(root: TurnNode, summary: TraceRootSummary): RunFacts {
  const nodes = subtree(root);
  const shares = nodes.flatMap((node) => node.contextWindow && node.contextTokens !== undefined ? [node.contextTokens / node.contextWindow] : []);
  return {
    botId: root.botId,
    startedAt: summary.startedAt,
    running: summary.running,
    timed: summary.timed,
    durationMs: summary.durationMs,
    tokens: summary.tokens,
    input: summary.input,
    cachedInput: summary.cachedInput,
    complete: summary.usageStatus === "complete",
    tools: summary.tools,
    toolErrors: nodes.reduce((sum, node) => sum + node.toolErrors, 0),
    endedWithError: root.status === "error",
    contextShare: shares.length ? Math.max(...shares) : null,
  };
}

/** Each bot's median time and tokens over its finished runs that started at `since` or later. */
export function botUsuals(runs: readonly RunFacts[], since: number): Map<string, BotUsual> {
  const byBot = new Map<string, RunFacts[]>();
  for (const run of runs) {
    if (run.running || run.startedAt < since) continue;
    const list = byBot.get(run.botId) ?? [];
    list.push(run);
    byBot.set(run.botId, list);
  }
  const usual = (values: number[]) => values.length >= FLAG_RULES.baselineRuns ? median(values) : null;
  return new Map([...byBot].map(([botId, list]) => [botId, {
    durationMs: usual(list.filter((run) => run.timed && run.durationMs > 0).map((run) => run.durationMs)),
    tokens: usual(list.filter((run) => run.tokens > 0).map((run) => run.tokens)),
  }]));
}

/** What stands out in one finished run, against its bot's usual run. */
export function flagRun(run: RunFacts, usual: BotUsual | undefined): UsageFlag[] {
  if (run.running) return [];
  const rules = FLAG_RULES;
  const flags: UsageFlag[] = [];
  const medianMs = usual?.durationMs;
  if (run.timed && medianMs && run.durationMs > rules.longMinMs && run.durationMs > rules.longFactor * medianMs) {
    flags.push({ kind: "long", durationMs: run.durationMs, medianMs });
  }
  const medianTokens = usual?.tokens;
  if (medianTokens && run.tokens > rules.heavyFactor * medianTokens) flags.push({ kind: "heavy", tokens: run.tokens, median: medianTokens });
  const errorShare = run.tools > 0 ? run.toolErrors / run.tools : 0;
  if (run.toolErrors >= rules.errorsMin || (run.toolErrors >= rules.errorsShareMin && errorShare >= rules.errorsShare) || run.endedWithError) {
    flags.push({ kind: "errors", toolErrors: run.toolErrors, tools: run.tools, endedWithError: run.endedWithError });
  }
  if (run.complete && run.input > rules.cachePromptOver && run.cachedInput / run.input < rules.cacheShareBelow) {
    flags.push({ kind: "cache", cachedShare: run.cachedInput / run.input, input: run.input });
  }
  if (run.contextShare !== null && run.contextShare > rules.contextShareOver) flags.push({ kind: "context", share: run.contextShare });
  return flags;
}

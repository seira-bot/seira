// Wire shapes of Spending's "Needs a look": finished runs that fixed rules flag, with the numbers that tripped them.
import type { TraceSource } from "./usage-trace.ts";

/** Every threshold of the rules. Time and tokens compare a run with the median of its bot's runs. */
export const FLAG_RULES = {
  /** A bot's runs in this many days, up to the end of the period, make its median. */
  baselineDays: 30,
  /** The time and token rules wait until a bot has this many runs in those days. */
  baselineRuns: 10,
  longFactor: 3,
  longMinMs: 10 * 60_000,
  heavyFactor: 3,
  errorsMin: 3,
  errorsShare: 0.2,
  /** One failed call in a short run is ordinary, so the share counts from this many errors. */
  errorsShareMin: 2,
  cacheShareBelow: 0.3,
  cachePromptOver: 50_000,
  contextShareOver: 0.85,
} as const;

/** The most flagged runs one answer lists. */
export const FLAG_LIST_MAX = 20;

export type UsageFlag =
  | { kind: "long"; durationMs: number; medianMs: number }
  | { kind: "heavy"; tokens: number; median: number }
  | { kind: "errors"; toolErrors: number; tools: number; endedWithError: boolean }
  | { kind: "cache"; cachedShare: number; input: number }
  | { kind: "context"; share: number };

export type UsageFlagKind = UsageFlag["kind"];

export interface FlaggedRun {
  /** The trace root, as `/api/usage/traces/:id` takes it. */
  id: string;
  title: string;
  threadId: string;
  botId: string;
  botName: string;
  source: TraceSource;
  startedAt: number;
  durationMs: number;
  timed: boolean;
  tokens: number;
  costUsd: number | null;
  flags: UsageFlag[];
  /** What the run's bot wrote about it through the built-in workflow "Review bot work". */
  cause?: { text: string; at: number };
}

export interface UsageFlags {
  from: string;
  to: string;
  /** Flagged runs in the whole period; `runs` holds the first FLAG_LIST_MAX, most flags first, then the costliest. */
  count: number;
  runs: FlaggedRun[];
}

/** The owner's "Review wasteful runs": off by default. `writer` is the bot that writes reviews; null means the bot that did the run.
 * `causes`: each flagged run's bot also writes its cause by itself, through the built-in workflow "Review bot work". */
export interface RunReviewSettings {
  on: boolean;
  writer: string | null;
  causes: boolean;
}

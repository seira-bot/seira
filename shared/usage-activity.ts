// Wire shape of GET /api/usage/activity: a period's usage per day, when it was busiest, and what stands out.

/** One UTC day. `tokens` is fresh input plus output, as the usage bars count it. */
export interface UsageActivityDay {
  day: string;
  tokens: number;
  costUsd: number | null;
  turns: number;
}

/** A fact about the period, found by a fixed rule; the renderer words it. */
export type UsageInsight =
  /** The bot with the highest cost, and its share of the period's cost. */
  | { kind: "topBot"; botId: string; botName: string; costUsd: number; percent: number }
  /** The share of tokens spent in runs a routine started. */
  | { kind: "routineShare"; percent: number }
  /** The share of input read from the cache, and the same share for the days just before (null when they had none). */
  | { kind: "cacheRate"; percent: number; before: number | null }
  /** The day with the most tokens, as a multiple of an average day that had any. */
  | { kind: "peakDay"; day: string; tokens: number; times: number };

export interface UsageActivity {
  from: string;
  to: string;
  days: UsageActivityDay[];
  /** In the time zone the request named: weekday 0 is Sunday, hour 0 to 23. Null when the period has no usage. */
  busiest: { weekday: number; hour: number } | null;
  insights: UsageInsight[];
}

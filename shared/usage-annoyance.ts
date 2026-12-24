/** Below this many messages a rate says little, and the page marks it. */
export const ANNOYANCE_MIN_MESSAGES = 20;

export interface AnnoyanceGroup {
  key: string;
  /** The bot's name, or the model's version when nothing else names it. */
  label: string;
  /** For a model: the id its newest turn recorded, which an engine's own list can name. */
  model?: string;
  /** The owner's messages about an answer of this bot or model, and how many of them had a sign of annoyance. */
  messages: number;
  annoyed: number;
}

/** The owner's own typed messages, each counted for the turn before it: the decision model's verdict where there is one, else
 * an estimate from words alone. */
export interface AnnoyanceView {
  from: string;
  to: string;
  messages: number;
  annoyed: number;
  /** How many of `messages` the decision model judged; the rest are estimates. */
  judged: number;
  bots: AnnoyanceGroup[];
  models: AnnoyanceGroup[];
}

export type AnnoyanceProvider = "jev" | "workersai" | "openrouter" | "custom" | "gemini";

/** Why nothing can be judged: helper models are off, or no key of the person's own can take the messages. */
export type AnnoyanceCheckMissing = "off" | "key";

export type AnnoyanceCheckStop = "stopped" | "changed" | "rejected" | "limited" | "failing" | "unsaved";

export interface AnnoyanceCheckRun {
  running: boolean;
  /** Messages in the run, and how many have a verdict or were given up on. */
  total: number;
  done: number;
  failed: number;
  /** Why it ended before the last message. */
  ended?: AnnoyanceCheckStop;
}

export interface AnnoyanceCheckState {
  missing?: AnnoyanceCheckMissing;
  /** The last run since the server started. */
  run?: AnnoyanceCheckRun;
}

/** What a check would send, shown before anything is sent. */
export interface AnnoyanceQuote {
  id: string;
  messages: number;
  /** Estimates in the period beyond the most one check takes. */
  left: number;
  provider: AnnoyanceProvider;
  model?: string;
  /** The host, when it is not the provider's own. */
  host?: string;
  /** Null when the price is not known. */
  costUsd: number | null;
}

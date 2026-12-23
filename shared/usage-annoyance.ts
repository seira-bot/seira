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

/** An estimate from words alone: the owner's own typed messages, each counted for the turn before it. */
export interface AnnoyanceView {
  from: string;
  to: string;
  messages: number;
  annoyed: number;
  bots: AnnoyanceGroup[];
  models: AnnoyanceGroup[];
}

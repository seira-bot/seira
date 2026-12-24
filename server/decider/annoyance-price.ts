// What judging messages costs, for the quote. A provider's list price where one is published, OpenRouter's live catalog for
// its models, and null for anything else: an unknown price is said, never guessed.
import type { AppConfig } from "../config.ts";
import type { HelperAccount } from "./accounts.ts";
import { ANNOYANCE_QUESTIONS } from "./annoyance.ts";
import { GEMINI_DECIDER_URL } from "./gemini.ts";
import { deciderApi, deciderModel } from "./index.ts";
import { JEV_DEFAULT_BASE_URL, jevRequestBody } from "./jev.ts";
import { chatRequestBody, OPENROUTER_DEFAULT_BASE_URL, openrouterEndpoint } from "./openrouter.ts";
import { WORKERS_AI_DEFAULT_BASE_URL } from "./workers-ai.ts";

export interface TokenPrice {
  /** US dollars for one token. */
  input: number;
  output: number;
  /** US dollars for one request, on top of its tokens. */
  request?: number;
}

const PER_MILLION = 1_000_000;
/** List prices in December 2026, at each provider's own address. Where sources differ, the higher one. Output is free. */
const LIST_PRICE: Partial<Record<HelperAccount["provider"], { api: string; input: number }>> = {
  jev: { api: JEV_DEFAULT_BASE_URL, input: 0.042 },
  workersai: { api: WORKERS_AI_DEFAULT_BASE_URL, input: 0.09 },
  gemini: { api: GEMINI_DECIDER_URL, input: 0.1 },
};
const CATALOG_TIMEOUT_MS = 5_000;
/** Low, so the quote is rather too high: Indonesian takes more tokens for its length than English. */
const CHARS_PER_TOKEN = 3;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const dollars = (value: unknown): number | null => {
  const read = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof read === "number" && Number.isFinite(read) && read >= 0 ? read : null;
};

/** The catalog is public: no key goes with the request. */
async function openrouterPrice(cfg: AppConfig, fetchImpl: typeof fetch): Promise<TokenPrice | null> {
  const endpoint = openrouterEndpoint(cfg.decider?.openrouterBaseUrl, "models");
  if (!endpoint) return null;
  endpoint.searchParams.set("output_modalities", deciderApi(cfg) === "decisions" ? "decisions" : "text");
  try {
    const response = await fetchImpl(endpoint, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS), redirect: "error" });
    if (!response.ok) { await response.body?.cancel(); return null; }
    const body = await response.json() as unknown;
    const found = isRecord(body) && Array.isArray(body.data) ? body.data.find((entry) => isRecord(entry) && entry.id === deciderModel(cfg)) as unknown : null;
    const pricing = isRecord(found) && isRecord(found.pricing) ? found.pricing : null;
    const input = dollars(pricing?.prompt), output = dollars(pricing?.completion);
    const request = pricing?.request === undefined ? 0 : dollars(pricing.request);
    return input === null || output === null || request === null ? null : { input, output, ...(request ? { request } : {}) };
  } catch {
    return null;
  }
}

const DEFAULT_API: Partial<Record<HelperAccount["provider"], string>> = {
  jev: JEV_DEFAULT_BASE_URL, workersai: WORKERS_AI_DEFAULT_BASE_URL, gemini: GEMINI_DECIDER_URL, openrouter: OPENROUTER_DEFAULT_BASE_URL,
};

/** The host the messages go to when it is not the provider's own. */
export function otherHost(account: HelperAccount): string | undefined {
  return account.api.replace(/\/+$/, "") === DEFAULT_API[account.provider] ? undefined : new URL(account.api).host;
}

export async function annoyancePrice(cfg: AppConfig, account: HelperAccount, fetchImpl: typeof fetch = fetch): Promise<TokenPrice | null> {
  if (account.provider === "openrouter") return openrouterPrice(cfg, fetchImpl);
  const listed = LIST_PRICE[account.provider];
  return listed && account.api.replace(/\/+$/, "") === listed.api ? { input: listed.input / PER_MILLION, output: 0 } : null;
}

export function annoyanceCost(states: readonly unknown[], price: TokenPrice, chat: boolean): number {
  return states.reduce<number>((total, state) => {
    const body = chatRequestBody(state, ANNOYANCE_QUESTIONS, "");
    const sent = JSON.stringify(chat ? body : jevRequestBody(state, ANNOYANCE_QUESTIONS));
    return total + Math.ceil(sent.length / CHARS_PER_TOKEN) * price.input + body.max_tokens * price.output + (price.request ?? 0);
  }, 0);
}

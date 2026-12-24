// Settles the estimates of annoyed messages with the decision model. Security invariants: message text leaves only after the
// owner confirmed a quote, only the messages in that quote, only to the account it named, and never through Cloud's relay.
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { AnnoyanceCheckRun, AnnoyanceCheckState, AnnoyanceCheckStop, AnnoyanceQuote } from "../shared/usage-annoyance.ts";
import { countedMessages, ownTypedWords } from "./annoyance-record.ts";
import { keepVerdict, readVerdicts, readyVerdicts, verdictHasher, type SentMessage } from "./annoyance-verdicts.ts";
import type { AppConfig } from "./config.ts";
import type { HelperAccount } from "./decider/accounts.ts";
import { annoyanceCost, annoyancePrice, otherHost, type TokenPrice } from "./decider/annoyance-price.ts";
import { annoyanceAccount, annoyanceState, ANNOYANCE_QUESTIONS, ANNOYANCE_TIMEOUT_MS } from "./decider/annoyance.ts";
import { customDeciderApi, deciderApi, deciderModel, type Decider } from "./decider/index.ts";
import type { DeciderFailure } from "./decider/types.ts";
import type { Message } from "./store.ts";

/** The most messages one check takes, newest first. */
export const ANNOYANCE_CHECK_MAX = 500;
const QUOTE_TTL_MS = 10 * 60_000;
const AT_ONCE = 4;
/** This many failures in a row end the check: the provider is down, not one message odd. */
const FAILURES_MAX = 5;

export interface AnnoyanceCheckDeps {
  dataDir: string;
  config(): AppConfig;
  decider: Pick<Decider, "ask">;
  messages(threadId: string): readonly Message[];
  price?(cfg: AppConfig, account: HelperAccount): Promise<TokenPrice | null>;
  now?(): number;
}

/** No text: the words are read again right before they are sent. */
interface Item { hash: string; of: Required<SentMessage>[] }
interface Held { id: string; until: number; account: string; items: Item[]; messages: number }

export type QuoteResult = { ok: true; quote: AnnoyanceQuote | null } | { ok: false; missing: "off" | "key" };
export type StartResult = "started" | "running" | "expired" | "changed";

const modelOf = (cfg: AppConfig, account: HelperAccount): string | undefined =>
  account.provider === "openrouter" ? deciderModel(cfg) : account.provider === "custom" ? cfg.decider?.customModel?.trim() || undefined : undefined;

/** Where the messages would go and whose key pays: any change to it after the quote needs a new quote. It holds the key, so it
 * stays in memory. */
function destination(cfg: AppConfig): string | null {
  const found = annoyanceAccount(cfg);
  if (!("account" in found)) return null;
  const { provider, api, accountId, token } = found.account;
  return JSON.stringify([provider, api, token, accountId ?? "", modelOf(cfg, found.account) ?? "", provider === "openrouter" ? deciderApi(cfg) : provider === "custom" ? customDeciderApi(cfg) : ""]);
}

function endedBy(reason: DeciderFailure): AnnoyanceCheckStop | null {
  if (reason === "rejected") return "rejected";
  if (reason === "rate_limited") return "limited";
  if (reason === "disabled" || reason === "no_key" || reason === "misconfigured") return "changed";
  return null;
}

export function createAnnoyanceCheck(deps: AnnoyanceCheckDeps) {
  const now = deps.now ?? Date.now;
  const price = deps.price ?? annoyancePrice;
  let held: Held | null = null;
  let run: AnnoyanceCheckRun | null = null;
  let stop: AbortController | null = null;
  let running: Promise<void> = Promise.resolve();

  /** What each of the owner's sends in a chat says now; a deleted message is not there. */
  function sentIn(threadId: string): Map<string, string> {
    const sent = new Map<string, string>();
    for (const message of deps.messages(threadId)) {
      if (message.role === "user" && message.kind === "text" && message.sendId && message.text && !sent.has(message.sendId)) sent.set(message.sendId, message.text);
    }
    return sent;
  }

  /** The words of each counted message that has no verdict yet, newest first, the same words once. */
  async function pending(range: { from: Date; to: Date }): Promise<{ items: Item[]; states: { message: string }[]; messages: number; left: number }> {
    const verdicts = readVerdicts(deps.dataDir);
    const open = (await countedMessages(deps.dataDir, range)).map(({ row }) => row).filter((row) => row.send && !verdicts.of(row)).reverse();
    const threads = new Map<string, Map<string, string>>();
    const wordsOf = (threadId: string, send: string): string => {
      let sent = threads.get(threadId);
      if (!sent) threads.set(threadId, sent = sentIn(threadId));
      return ownTypedWords(sent.get(send) ?? "");
    };
    const hash = open.length ? verdictHasher(deps.dataDir) : null;
    const items = new Map<string, Item>(), states: { message: string }[] = [];
    let messages = 0, left = 0;
    for (const { threadId, send } of open) {
      const state = annoyanceState(wordsOf(threadId, send!));
      if (!state) continue;
      const id = hash!(state.message), of = { threadId, send: send! };
      const known = verdicts.byHash(id);
      if (known) { await keepVerdict(deps.dataDir, [of], id, known); continue; }
      if (messages >= ANNOYANCE_CHECK_MAX) { left += 1; continue; }
      messages += 1;
      const item = items.get(id);
      if (item) item.of.push(of);
      else { items.set(id, { hash: id, of: [of] }); states.push(state); }
    }
    return { items: [...items.values()], states, messages, left };
  }

  async function work(quote: Held, state: AnnoyanceCheckRun, signal: AbortController): Promise<void> {
    let next = 0, failures = 0;
    let hash: (words: string) => string;
    try {
      hash = verdictHasher(deps.dataDir);
      await readyVerdicts(deps.dataDir);
    } catch {
      state.ended ??= "unsaved";
      state.running = false;
      return;
    }
    const unchanged = (item: Item) => {
      let state: { message: string } | null = null;
      const chats = new Map([...new Set(item.of.map(({ threadId }) => threadId))].map((threadId) => [threadId, sentIn(threadId)]));
      const of = item.of.filter(({ threadId, send }) => {
        const now = annoyanceState(ownTypedWords(chats.get(threadId)!.get(send) ?? ""));
        if (!now || hash(now.message) !== item.hash) return false;
        state = now;
        return true;
      });
      return state ? { state: state as { message: string }, of } : null;
    };
    const end = (why: AnnoyanceCheckStop) => { state.ended ??= why; signal.abort(); };
    const worker = async () => {
      while (next < quote.items.length && !signal.signal.aborted) {
        const item = quote.items[next++]!;
        const found = unchanged(item);
        if (!found) { state.failed += item.of.length; state.done += item.of.length; await setImmediate(); continue; }
        // No await between this check and `ask`, which reads the settings at once.
        if (destination(deps.config()) !== quote.account) return end("changed");
        const result = await deps.decider.ask("annoyance", found.state, ANNOYANCE_QUESTIONS, { timeoutMs: ANNOYANCE_TIMEOUT_MS, signal: signal.signal });
        if (result.ok) {
          failures = 0;
          try {
            await keepVerdict(deps.dataDir, found.of, item.hash, { level: result.answers.level.level, aim: result.answers.aim.choice });
          } catch { return end("unsaved"); }
          state.failed += item.of.length - found.of.length;
        } else {
          if (result.reason === "cancelled") return;
          const ended = endedBy(result.reason);
          if (ended) return end(ended);
          state.failed += item.of.length;
          failures += 1;
          if (failures >= FAILURES_MAX) end("failing");
        }
        state.done += item.of.length;
      }
    };
    try {
      await Promise.all(Array.from({ length: AT_ONCE }, worker));
    } catch {
      end("failing");
    } finally {
      state.running = false;
    }
  }

  return {
    state(): AnnoyanceCheckState {
      const found = annoyanceAccount(deps.config());
      return { ...("missing" in found ? { missing: found.missing } : {}), ...(run ? { run: { ...run } } : {}) };
    },
    /** What a check of the period would send and cost. It sends no message; null when every message it can find has a verdict. */
    async quote(range: { from: Date; to: Date }): Promise<QuoteResult> {
      const cfg = deps.config();
      const found = annoyanceAccount(cfg), account = destination(cfg);
      if ("missing" in found) return { ok: false, missing: found.missing };
      const { items, states, messages, left } = await pending(range);
      if (!items.length) { held = null; return { ok: true, quote: null }; }
      const model = modelOf(cfg, found.account), host = otherHost(found.account);
      const rate = await price(cfg, found.account);
      const id = randomUUID();
      held = { id, until: now() + QUOTE_TTL_MS, account: account!, items, messages };
      return { ok: true, quote: {
        id, messages, left, provider: found.account.provider, ...(model ? { model } : {}),
        ...(host ? { host } : {}),
        costUsd: rate ? annoyanceCost(states, rate, found.account.provider === "openrouter" && deciderApi(cfg) === "chat") : null,
      } };
    },
    /** Starts the check of one quote, once. */
    start(id: string): StartResult {
      if (run?.running) return "running";
      const quote = held;
      if (!quote || quote.id !== id || now() > quote.until) return "expired";
      held = null;
      if (destination(deps.config()) !== quote.account) return "changed";
      run = { running: true, total: quote.messages, done: 0, failed: 0 };
      stop = new AbortController();
      running = work(quote, run, stop);
      return "started";
    },
    stop(): void {
      if (!run?.running) return;
      run.ended ??= "stopped";
      stop?.abort();
    },
    settled: () => running,
  };
}

export type AnnoyanceCheck = ReturnType<typeof createAnnoyanceCheck>;

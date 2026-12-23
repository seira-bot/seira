// Spends one usage-limit reset that OpenAI saved for a ChatGPT account, through that account's own Codex.
// Security invariants:
// - A reset can't be undone. An attempt is on disk, synced, before Codex is asked; one whose outcome is unknown is only
//   ever asked again with the same key and credit, and no new key is made for that account until it is settled.
// - One attempt runs at a time, over all accounts, and each reads the account again right before it spends.
// - An automatic use needs the owner's setting at that moment. No bot tool or bot-writable setting reaches this module.
// - The journal names an account only by hashes, and nothing Codex answers is logged or shown.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";

import { writeFileDurably } from "./atomic.ts";
import { parseResetCredits, READ_TIMEOUT_MS, record, savedResetsAt, type ResetCredit, type ResetCredits } from "./codex-saved-resets.ts";
import { withCodexAccountSession, type CodexAccountSession, type CodexAccountSource, type OpenCodexSession } from "./drivers/codex-account-session.ts";
import { CodexRpcError } from "./drivers/codex-errors.ts";
import { codexHome } from "./drivers/codex-identity.ts";
import type { SavedCodexResetsConfig } from "./saved-resets-config.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
export const RESET_COOLDOWN_MS = MINUTE_MS;
/** A limit that resets by itself within this time is waited for. */
export const WORTH_A_RESET_MS = HOUR_MS;
/** A reset this close to its end may be used although the owner keeps that many. */
export const EXPIRES_SOON_MS = 12 * HOUR_MS;
const HISTORY_MS = 24 * HOUR_MS;
/** Codex itself waits 10 s for OpenAI (codex-rs app-server, rate_limit_resets), then answers with an error. */
const CONSUME_TIMEOUT_MS = 30_000;
/** JSON-RPC's invalid request, unknown method and invalid params: Codex answers these before it asks OpenAI. */
const NEVER_SENT: ReadonlySet<unknown> = new Set([-32600, -32601, -32602]);

const attemptSchema = z.object({
  key: z.string().uuid(), creditId: z.string().min(1).nullable(), account: z.array(z.string()).min(1), by: z.enum(["person", "automatic"]), startedAt: z.number(), askedAt: z.number(),
});
const useSchema = z.object({ account: z.array(z.string()).min(1), by: z.enum(["person", "automatic"]), at: z.number(), reset: z.boolean() });
const journalSchema = z.object({ pending: z.array(attemptSchema), uses: z.array(useSchema) });
type Attempt = z.output<typeof attemptSchema>;
type Journal = z.output<typeof journalSchema>;

export interface ResetRequest {
  engine: string;
  by: "person" | "automatic";
  /** When the turn that asks began. A reset used after that already answers it, also when the refusal arrived only after
   * the reset; the turn sent again begins later, so a limit it meets is a new one. */
  startedAt?: number;
}

export type ResetUse =
  /** `shared`: the reset an earlier turn already reported did it. Not shared may still be an earlier attempt whose answer
   * was lost, found now. */
  | { outcome: "reset"; left: number; shared: boolean; credits: ResetCredits | null }
  | { outcome:
    /** Codex can't be asked, or its answers or the journal can't be read. Nothing was spent. */
    | "unavailable"
    | "notAtLimit"
    /** A limit a reset does not lift: a spending cap, or the workspace's own. */
    | "otherLimit"
    | "nothingToReset" | "noCredit" | "alreadyRedeemed"
    /** Codex turned the request down before it asked OpenAI. */
    | "refused"
    /** It may have been spent: only a repeat of the same attempt can tell. */
    | "unsure"
    | "cooldown"
    /** The owner's setting is off, keeps the rest, or the limit resets soon or at an unknown time. */
    | "notAllowed" };

export interface CodexResetUseDeps {
  file: string;
  source(engine: string): CodexAccountSource | null;
  settings(): SavedCodexResetsConfig;
  open?: OpenCodexSession;
  now?(): number;
}

interface Reading {
  limit: "full" | "open" | "other";
  /** When every full window will have reset by itself; null when one does not say. */
  resetsAt: number | null;
  credits: ResetCredits | null;
  raw: unknown;
}

/** Codex's main bucket, as codex app-server-protocol v2/account.rs sends it. */
export function readAccountLimit(answer: unknown): Omit<Reading, "credits" | "raw"> | null {
  const result = record(answer);
  const bucket = record(record(result?.rateLimitsByLimitId)?.codex) ?? record(result?.rateLimits);
  if (!bucket) return null;
  const reached = bucket.rateLimitReachedType;
  if (bucket.spendControlReached === true || (typeof reached === "string" && reached.startsWith("workspace_"))) return { limit: "other", resetsAt: null };
  const windows = [bucket.primary, bucket.secondary].map(record).filter((window) => window !== null);
  const full = windows.filter((window) => typeof window.usedPercent === "number" && window.usedPercent >= 100);
  if (!full.length) return { limit: reached === "rate_limit_reached" ? "full" : "open", resetsAt: null };
  const resets = full.map((window) => typeof window.resetsAt === "number" && window.resetsAt > 0 ? window.resetsAt * 1000 : null);
  return { limit: "full", resetsAt: resets.some((at) => at === null) ? null : Math.max(...resets as number[]) };
}

/** Soonest to end first; one with no end last. */
export function usableCredits({ credits }: ResetCredits, now: number): ResetCredit[] {
  return (credits ?? []).filter((credit) => credit.expiresAt === null || credit.expiresAt > now)
    .sort((left, right) => (left.expiresAt ?? Infinity) - (right.expiresAt ?? Infinity));
}

/** True only when Codex's own list shows the credit can no longer be used: a capped list says nothing of what it leaves out. */
function creditGone({ raw, credits }: Reading, id: string | null): boolean {
  const rows = record(record(raw)?.rateLimitResetCredits)?.credits;
  if (!id || !credits || !Array.isArray(rows)) return false;
  const row = rows.map(record).find((candidate) => candidate?.id === id);
  return row ? row.status === "redeemed" : rows.length >= credits.available;
}

/** The strongest name both know decides: OpenAI's account, else the address, else the sign-in folder. */
function sameAccount(left: readonly string[], right: readonly string[]): boolean {
  for (const kind of ["account:", "email:", "home:"]) {
    const [one, two] = [left, right].map((names) => names.find((name) => name.startsWith(kind)));
    if (one && two) return one === two;
  }
  return false;
}

const named = (kind: string, value: string) => `${kind}:${createHash("sha256").update(value).digest("hex")}`;

export class CodexResetUse {
  private readonly deps: CodexResetUseDeps;
  private readonly now: () => number;
  private last: Promise<unknown> = Promise.resolve();

  constructor(deps: CodexResetUseDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  /** Never rejects. */
  use(request: ResetRequest): Promise<ResetUse> {
    const next = this.last.then(() => this.attempt(request)).catch((): ResetUse => ({ outcome: "unavailable" }));
    this.last = next;
    return next;
  }

  private async attempt(request: ResetRequest): Promise<ResetUse> {
    const source = this.deps.source(request.engine);
    if (!source || (request.by === "automatic" && !this.deps.settings().enabled)) return { outcome: source ? "notAllowed" : "unavailable" };
    const journal = this.load();
    if (!journal) return { outcome: "unavailable" };
    return (this.deps.open ?? withCodexAccountSession)(source, async (session) => {
      const person = record(record(await session.request("account/read", { refreshToken: false }, READ_TIMEOUT_MS))?.account);
      if (person?.type !== "chatgpt") return { outcome: "unavailable" };
      const reading = await this.read(session);
      if (!reading) return { outcome: "unavailable" };
      const accountId = record(reading.raw)?.accountId;
      const account = [
        ...(typeof accountId === "string" && accountId ? [named("account", accountId)] : []),
        ...(typeof person.email === "string" && person.email ? [named("email", person.email.toLowerCase())] : []),
        named("home", codexHome(source.env) ?? ""),
      ];
      return this.decide(session, request, journal, account, reading);
    });
  }

  private async decide(session: CodexAccountSession, request: ResetRequest, journal: Journal, account: string[], reading: Reading): Promise<ResetUse> {
    const now = this.now(), { credits } = reading;
    let pending = journal.pending.find((attempt) => sameAccount(attempt.account, account));
    if (pending && creditGone(reading, pending.creditId)) {
      this.settle(journal, pending, true, pending.askedAt);
      pending = undefined;
      if (reading.limit === "open" && credits) return { outcome: "reset", left: savedResetsAt(credits, now).available, shared: false, credits };
    }
    const uses = journal.uses.filter((use) => sameAccount(use.account, account));
    if (reading.limit !== "full") {
      if (reading.limit === "open" && request.startedAt !== undefined && uses.some((use) => use.reset && use.at >= request.startedAt!)) {
        return { outcome: "reset", left: credits ? savedResetsAt(credits, now).available : 0, shared: true, credits };
      }
      return { outcome: reading.limit === "open" ? "notAtLimit" : "otherLimit" };
    }
    const lastAsked = Math.max(pending?.askedAt ?? 0, ...uses.map((use) => use.at));
    if (now - lastAsked < RESET_COOLDOWN_MS) return { outcome: "cooldown" };
    if (request.by === "automatic") {
      const { enabled, keep = 0 } = this.deps.settings();
      if (!enabled || reading.resetsAt === null || reading.resetsAt - now <= WORTH_A_RESET_MS) return { outcome: "notAllowed" };
      if (uses.some((use) => use.by === "automatic" && now - use.at < HOUR_MS)) return { outcome: "cooldown" };
      const usable = credits ? usableCredits(credits, now) : [];
      if (!pending && !usable.length) return { outcome: credits?.available === 0 ? "noCredit" : "unavailable" };
      // A repeat may spend one too, so the owner's number holds for it; the person can still repeat it.
      const spends = pending?.creditId ? usable.find((credit) => credit.id === pending.creditId) : usable[0];
      const endsSoon = typeof spends?.expiresAt === "number" && spends.expiresAt - now <= EXPIRES_SOON_MS;
      if (keep > 0 && !endsSoon && (!credits || savedResetsAt(credits, now).available <= keep)) return { outcome: "notAllowed" };
    }
    if (!pending && !credits) return { outcome: "unavailable" };
    if (!pending && savedResetsAt(credits!, now).available === 0) return { outcome: "noCredit" };
    const attempt: Attempt = pending ? { ...pending, askedAt: now }
      : { key: randomUUID(), creditId: usableCredits(credits!, now)[0]?.id ?? null, account, by: request.by, startedAt: now, askedAt: now };
    journal.pending = [...journal.pending.filter((other) => other.key !== attempt.key), attempt];
    this.save(journal);
    return this.consume(session, journal, attempt, pending !== undefined, credits);
  }

  private async consume(session: CodexAccountSession, journal: Journal, attempt: Attempt, repeated: boolean, before: ResetCredits | null): Promise<ResetUse> {
    let outcome: unknown;
    try {
      const { key: idempotencyKey, creditId } = attempt;
      outcome = record(await session.request("account/rateLimitResetCredit/consume", { idempotencyKey, ...(creditId ? { creditId } : {}) }, CONSUME_TIMEOUT_MS))?.outcome;
    } catch (error) {
      if (repeated || !(error instanceof CodexRpcError) || !NEVER_SENT.has(error.code)) return { outcome: "unsure" };
      this.settle(journal, attempt, false, this.now());
      return { outcome: "refused" };
    }
    if (outcome !== "reset" && outcome !== "nothingToReset" && outcome !== "noCredit" && outcome !== "alreadyRedeemed") return { outcome: "unsure" };
    const after = outcome === "reset" || outcome === "alreadyRedeemed" ? await this.read(session).catch(() => null) : null;
    const done = outcome === "reset" || (outcome === "alreadyRedeemed" && after?.limit === "open");
    this.settle(journal, attempt, done, this.now());
    if (!done) return { outcome: outcome as "nothingToReset" | "noCredit" | "alreadyRedeemed" };
    const counted = after?.credits ?? null, now = this.now();
    const left = counted ? savedResetsAt(counted, now).available : Math.max(0, (before ? savedResetsAt(before, now).available : 0) - (outcome === "reset" ? 1 : 0));
    return { outcome: "reset", left, shared: false, credits: counted };
  }

  private async read(session: CodexAccountSession): Promise<Reading | null> {
    const raw = await session.request("account/rateLimits/read", undefined, READ_TIMEOUT_MS);
    const limit = readAccountLimit(raw);
    return limit && { ...limit, credits: parseResetCredits(raw), raw };
  }

  /** The attempt's outcome is known. A save that fails leaves it on disk as unknown, and a repeat under its key spends nothing. */
  private settle(journal: Journal, attempt: Attempt, reset: boolean, at: number): void {
    journal.pending = journal.pending.filter((other) => other.key !== attempt.key);
    journal.uses.push({ account: attempt.account, by: attempt.by, at, reset });
    try { this.save(journal); } catch (error) { console.error(`saved resets: could not save: ${error instanceof Error ? error.message : String(error)}`); }
  }

  /** Null when it can't be read: an attempt it may hold is not known, so nothing may be spent. */
  private load(): Journal | null {
    let text: string;
    try { text = readFileSync(this.deps.file, "utf8"); } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? { pending: [], uses: [] } : null;
    }
    try { return journalSchema.parse(JSON.parse(text)); } catch { return null; }
  }

  private save(journal: Journal): void {
    const since = this.now() - HISTORY_MS;
    journal.uses = journal.uses.filter((use) => use.at > since);
    writeFileDurably(this.deps.file, JSON.stringify(journal), { mode: 0o600 });
  }
}

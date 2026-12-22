// The usage-limit resets OpenAI saved for a ChatGPT account, as that account's own Codex reports them.
// Verified against openai/codex main, app-server-protocol v2/account.rs: times are epoch seconds, `credits` is null when
// only the count is known and may be capped below the count, and an unknown status or type arrives as "unknown".
import type { SavedResets } from "../shared/limit-reset.ts";
import type { InstanceConfig, InstanceConfigMap, ProviderSnapshot } from "./contracts.ts";
import { withCodexAccountSession, type CodexAccountSource, type OpenCodexSession } from "./drivers/codex-account-session.ts";
import { codexBaseEnv } from "./drivers/codex-env.ts";
import { codexHome } from "./drivers/codex-identity.ts";
import { codexVersionAtLeast } from "./drivers/codex-release.ts";

/** codex-cli 0.143.0 is the first that can spend one chosen reset (`creditId`). */
export const SAVED_RESETS_CODEX = "0.143.0";
export const SAVED_RESETS_MAX_AGE_MS = 5 * 60_000;
export const READ_TIMEOUT_MS = 15_000;

export interface ResetCredit { id: string; expiresAt: number | null }

export interface ResetCredits {
  /** How many the account can use, also when `credits` lists fewer. */
  available: number;
  /** The usable ones Codex named; null when it gave only the count. */
  credits: ResetCredit[] | null;
}

export const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** Null when the answer does not say: an answer that is missing or malformed is never "none left". */
export function parseResetCredits(result: unknown): ResetCredits | null {
  const summary = record(record(result)?.rateLimitResetCredits);
  const count = summary?.availableCount;
  if (!summary || typeof count !== "number" || !Number.isInteger(count) || count < 0) return null;
  if (!Array.isArray(summary.credits)) return { available: count, credits: null };
  const credits = summary.credits.flatMap((entry): ResetCredit[] => {
    const row = record(entry);
    if (!row || typeof row.id !== "string" || !row.id || row.status !== "available" || row.resetType !== "codexRateLimits") return [];
    return [{ id: row.id, expiresAt: typeof row.expiresAt === "number" && Number.isFinite(row.expiresAt) ? row.expiresAt * 1000 : null }];
  });
  return { available: count, credits };
}

/** The resets left at `now`: one that ran out since the read no longer counts. */
export function savedResetsAt({ available, credits }: ResetCredits, now: number): SavedResets {
  const listed = credits ?? [];
  const expired = listed.filter((credit) => credit.expiresAt !== null && credit.expiresAt <= now).length;
  const next = listed.flatMap((credit) => credit.expiresAt !== null && credit.expiresAt > now ? [credit.expiresAt] : []);
  return { available: Math.max(0, available - expired), nextExpiresAt: next.length ? Math.min(...next) : null };
}

/** How to ask this AI's own Codex about its account; null unless it runs on a ChatGPT sign-in of Codex itself. */
export function savedResetSource(entry: InstanceConfig | undefined, snapshot: ProviderSnapshot | undefined): CodexAccountSource | null {
  if (entry?.driver !== "codex" || entry.enabled === false || entry.access === "api") return null;
  const config = record(entry.config) ?? {};
  if (config.authMode || config.endpoint || config.managed || config.requireApiKey === true) return null;
  if (snapshot?.state !== "available" || snapshot.authenticated !== true || snapshot.billing !== "subscription" || snapshot.account?.method === "api-key") return null;
  if (!codexVersionAtLeast(snapshot.version, SAVED_RESETS_CODEX)) return null;
  return { cli: typeof config.cli === "string" && config.cli.trim() ? config.cli : "codex", env: codexBaseEnv(entry.environment ?? {}) };
}

export interface CodexSavedResetsDeps {
  configs(): InstanceConfigMap;
  snapshot(engine: string): ProviderSnapshot | undefined;
  open?: OpenCodexSession;
  now?(): number;
}

interface Reading { at: number; credits: ResetCredits | null }

export class CodexSavedResets {
  private readonly deps: CodexSavedResetsDeps;
  private readonly now: () => number;
  /** By Codex program and home, so two AIs on one sign-in are read once and a changed sign-in folder starts unknown. */
  private readonly readings = new Map<string, Reading>();
  private readonly reading = new Map<string, Promise<void>>();

  constructor(deps: CodexSavedResetsDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  source(engine: string): CodexAccountSource | null {
    return savedResetSource(this.deps.configs()[engine], this.deps.snapshot(engine));
  }

  /** Undefined while it is not known. */
  known(engine: string): SavedResets | undefined {
    const source = this.source(engine);
    const credits = source && this.readings.get(keyOf(source))?.credits;
    return credits ? savedResetsAt(credits, this.now()) : undefined;
  }

  /** Two AIs on one Codex sign-in, by its program's home or by the address both are signed in with. */
  sameAccount(engine: string, other: string): boolean {
    const [one, two] = [this.source(engine), this.source(other)];
    if (!one || !two) return false;
    const [mine, theirs] = [engine, other].map((id) => this.deps.snapshot(id)?.account?.email?.toLowerCase());
    return codexHome(one.env) === codexHome(two.env) || (mine !== undefined && mine === theirs);
  }

  /** What Codex said just now, outside this reader. */
  note(engine: string, credits: ResetCredits): void {
    const source = this.source(engine);
    if (source) this.readings.set(keyOf(source), { at: this.now(), credits });
  }

  /** Reads each signed-in Codex account whose last answer is older than `maxAgeMs`. Never rejects. */
  async refresh(maxAgeMs = SAVED_RESETS_MAX_AGE_MS): Promise<void> {
    const sources = new Map(Object.keys(this.deps.configs()).flatMap((engine) => {
      const source = this.source(engine);
      return source ? [[keyOf(source), source] as const] : [];
    }));
    for (const key of this.readings.keys()) if (!sources.has(key)) this.readings.delete(key);
    await Promise.all([...sources].map(([key, source]) => {
      const last = this.readings.get(key);
      if (last && this.now() - last.at < maxAgeMs) return;
      let running = this.reading.get(key);
      if (!running) {
        const began = this.now();
        running = this.read(source).then((credits) => {
          if ((this.readings.get(key)?.at ?? began) <= began) this.readings.set(key, { at: this.now(), credits });
        }).finally(() => this.reading.delete(key));
        this.reading.set(key, running);
      }
      return running;
    }));
  }

  private async read(source: CodexAccountSource): Promise<ResetCredits | null> {
    try {
      return await (this.deps.open ?? withCodexAccountSession)(source, async ({ request }) => parseResetCredits(await request("account/rateLimits/read", undefined, READ_TIMEOUT_MS)));
    } catch {
      return null;
    }
  }
}

const keyOf = ({ cli, env }: CodexAccountSource) => `${cli}\u0000${codexHome(env)}`;

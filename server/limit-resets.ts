// When each engine's usage limit resets, from its plan usage and from the refusals its turns meet, so a limit-reset
// automation knows when to run, the app can warn before a limit is reached, and every new turn of every bot goes
// straight to another AI while one is held. The holds are saved: a restart or a sleep the Cloud was stopped for keeps them.
import { readFileSync } from "node:fs";

import { NEAR_LIMIT_PERCENT, type EngineLimit, type EngineLimitsReport, type LimitWindowName, type SavedResets } from "../shared/limit-reset.ts";
import { writeFileAtomic } from "./atomic.ts";
import { LIMIT_ACTIVE_MS, LIMIT_POLL_MS, limitReadDue } from "./limit-poll.ts";
import { claudeHasExtraUsageRoom, clearPlanUsageCache, loadPlanUsage, MONTHLY, type PlanAccount, type PlanProviderRow, type PlanUsageReport, type PlanWindow } from "./plan-usage.ts";
import type { RuntimeEvent } from "../shared/runtime-events.ts";
import { OPENCODE_GO_MODEL_PREFIX, typedOpenCodeModel } from "../shared/opencode-model-id.ts";

export { LIMIT_POLL_MS };
/** A refusal's reset is kept a little past its time, so a run due right then still finds it. */
const REFUSAL_GRACE_MS = 10 * 60_000;
const SOON_AFTER_REFUSAL_MS = 5_000;

type Driver = EngineLimit["driver"];

/** The drivers whose plan usage gives a limit to show and to route around. */
const REPORTED_DRIVERS: ReadonlySet<string> = new Set(["claude", "codex", "grok", "opencode", "antigravity", "commandCode"]);

interface WindowReading { window: LimitWindowName; used: number; resetsAt: number | null; decides: boolean }

function windowLine(name: LimitWindowName, window: PlanWindow, decides = true): WindowReading | null {
  if (!window.available || window.usedPercent === null) return null;
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  return { window: name, used: window.usedPercent, resetsAt: Number.isFinite(resetsAt) ? resetsAt : null, decides };
}

/** The windows a row reports. The month decides the limit only where it is the plan's own allowance: OpenCode Go's, or the
 * only window a plan has. Beside a 5-hour or weekly window it is a cap on top, and it only shows. */
function readWindows(row: PlanProviderRow): WindowReading[] {
  const month = row.extra.find((line) => line.label === MONTHLY && !line.spend);
  const rolling = row.fiveHour.available || row.weekly.available;
  const monthly = month ? windowLine("monthly", { available: true, remainingPercent: month.remainingPercent, usedPercent: month.usedPercent, resetsAt: month.resetsAt },
    row.driver === "opencode" || !rolling) : null;
  return [windowLine("5-hour", row.fiveHour), windowLine("weekly", row.weekly), monthly].filter((line) => line !== null);
}

/** An engine's limit from its plan-usage row. The windows at their limit decide, and all must reset, so the latest of
 * their resets counts; with none at the limit, the fullest window counts. Null when the row has no usage. */
export function engineLimitFromUsage(row: PlanProviderRow): EngineLimit | null {
  if (!row.ok || !REPORTED_DRIVERS.has(row.driver)) return null;
  const windows = readWindows(row);
  const base = { engine: row.id, name: row.name, driver: row.driver as Driver,
    windows: windows.map(({ window, used, resetsAt }) => ({ window, usedPercent: used, resetsAt })) };
  const deciding = windows.filter((line) => line.decides);
  if (!deciding.length) return { ...base, window: null, usedPercent: null, resetsAt: null, blocked: false };
  const full = deciding.filter((line) => line.used >= 100);
  if (full.length) {
    const latest = full.reduce((left, right) => (right.resetsAt ?? 0) > (left.resetsAt ?? 0) ? right : left);
    // Claude goes on past a full window on its paid extra usage while that has room, and Command Code on bought credits,
    // which its row does not count; their own refusal still holds them.
    return { ...base, window: latest.window, usedPercent: 100, resetsAt: full.some((line) => line.resetsAt === null) ? null : latest.resetsAt, blocked: row.driver !== "commandCode" && !claudeHasExtraUsageRoom(row) };
  }
  const fullest = [...deciding].sort((left, right) => right.used - left.used || (left.resetsAt ?? Infinity) - (right.resetsAt ?? Infinity))[0]!;
  return { ...base, window: fullest.window, usedPercent: fullest.used, resetsAt: fullest.resetsAt, blocked: false };
}

/** How far apart a refusal's reset and its window's own reset can be: a refusal names its minute, usage the second. */
const SAME_RESET_MS = 5 * 60_000;

/** A window's use only climbs until it resets, so a fall of this many points is a reset, not rounding. */
const RESET_DROP_PERCENT = 5;

const resetsWith = (resetsAt: number | null, held: number): boolean => resetsAt !== null && Math.abs(resetsAt - held) <= SAME_RESET_MS;

/** The most used of an engine's windows that reset at the hold's time; undefined when none does. */
function usedAtHold(limit: EngineLimit | undefined, held: number): number | undefined {
  const used = (limit?.windows ?? []).filter((line) => resetsWith(line.resetsAt, held)).map((line) => line.usedPercent);
  return used.length ? Math.max(...used) : undefined;
}

/** A refusal's hold that fresh usage shows is over: no window at its limit, and the window that refused has reset. It no
 * longer resets at the hold's time (a plan upgrade, a reset moved early or done outside the app), or it kept that time and
 * its use fell from `peak`: a Claude limit reset leaves the weekly window's day and time as they were. Every new turn goes
 * to another AI while the engine is held, so no turn could end the hold. Claude too: if it still refuses on a limit these
 * windows do not show, that refusal holds it again. */
function holdGone(row: PlanProviderRow, limit: EngineLimit, held: number, peak: number | undefined): boolean {
  if (limit.blocked || limit.usedPercent === null || limit.usedPercent >= 100) return false;
  return readWindows(row).filter((line) => line.decides).every((line) => {
    // A window with no use has no reset time until its next turn starts it.
    if (line.resetsAt === null) return line.used === 0;
    return !resetsWith(line.resetsAt, held) || (peak !== undefined && peak - line.used >= RESET_DROP_PERCENT);
  });
}

const PRODUCT_NAMES: Record<string, string> = {
  claudeAgent: "Claude",
  codex: "Codex",
  grokAgent: "Grok",
  opencodeGo: "OpenCode",
  antigravityAgent: "Antigravity",
  commandCodeAgent: "Command Code",
};

/** "Claude", "Codex", or the name the person gave that engine. */
export function engineLabel(engine: string, instance?: { displayName?: string; driverKind: string }): string {
  return instance?.displayName?.trim() || (instance ? PRODUCT_NAMES[instance.driverKind] ?? instance.driverKind : engine);
}

/** A line for the turn's text when its engine is nearly out of usage, so the bot can set up its own continuation. */
export function nearLimitNote(limit: EngineLimit | undefined, name: string, timeZone: string): string {
  if (!limit || limit.usedPercent === null || limit.usedPercent < NEAR_LIMIT_PERCENT) return "";
  let resets = "";
  if (limit.resetsAt !== null) {
    try { resets = `; it resets ${new Date(limit.resetsAt).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone })} (${timeZone})`; }
    catch { resets = `; it resets ${new Date(limit.resetsAt).toISOString()}`; }
  }
  return ` ${name}'s ${limit.window === "weekly" ? "weekly" : limit.window === "monthly" ? "monthly" : "usage"} limit is ${Math.round(limit.usedPercent)}% used${resets}.`;
}

export interface LimitClockOptions {
  /** The signed-in subscription engines whose usage can be read. */
  accounts: () => PlanAccount[];
  /** The address an account is signed in with, when its own sign-in says one. */
  email?: (engine: string) => string | undefined;
  /** The resets saved for that engine's account, when they are known. */
  savedResets?: (engine: string) => SavedResets | undefined;
  /** Plan usage for those engines; the default reads each engine's own sign-in, or SEIRA_TEST_PLAN_USAGE_FILE. */
  loadUsage?: (accounts: PlanAccount[], refresh: boolean) => Promise<PlanUsageReport>;
  /** Something is waiting on a reset time, so usage is checked again on its own. */
  waiting?: () => boolean;
  /** This engine's limit reset before the time it was held until, so what waits for that reset can run now. Called before
   * `onChange`. */
  onEarlyReset?: (engine: string) => void;
  /** The known reset times changed. */
  onChange?: () => void;
  /** Plan usage kept over time (plan-usage-history.ts): every read is offered to it, and while turns run usage is read
   * for it when it claims one, since a window's use only climbs while turns run. */
  history?: { claim(): boolean; record(report: PlanUsageReport): boolean };
  now?: () => number;
  /** Where the refusals' holds are kept across restarts; none in tests that need no file. */
  file?: string;
}

/** A test fixture's plan usage, read fresh each time so a test can move a reset. Never set outside tests. */
function fixtureUsage(path: string, now: number): PlanUsageReport {
  try {
    const report = JSON.parse(readFileSync(path, "utf8")) as PlanUsageReport;
    return { fetchedAt: new Date(now).toISOString(), providers: Array.isArray(report.providers) ? report.providers : [] };
  } catch {
    return { fetchedAt: new Date(now).toISOString(), providers: [] };
  }
}

/** With no reset time named, a usage limit holds its engine this long after its last refusal. */
export const UNNAMED_LIMIT_MS = 60 * 60_000;

export class LimitResetClock {
  private readonly options: LimitClockOptions;
  private readonly now: () => number;
  private usage = new Map<string, EngineLimit>();
  private readonly refusals = new Map<string, number>();
  /** Engines held by a refusal that named no reset time: the hold is a guess, never shown as a reset. */
  private readonly guessed = new Set<string>();
  /** When each hold began: a usage read from before it (a cached one) says nothing about whether it is over. */
  private readonly heldAt = new Map<string, number>();
  /** The most used a held window was seen since its hold began: less than this later means it reset. */
  private readonly peaks = new Map<string, number>();
  /** Holds that a turn or the person ended before their reset: the next usage read tells whether the limit did reset. */
  private readonly ended = new Map<string, { until: number; heldAt: number }>();
  private readonly turnEngines = new Map<string, string>();
  private checkedAt = 0;
  /** The last runtime event of any turn: while turns run, usage is kept five minutes fresh (limit-poll.ts). */
  private lastTurnAt = -Infinity;
  /** Reads in a row that failed: a quiet home retries them sooner than its hourly read (limit-poll.ts). */
  private failures = 0;
  private loading: Promise<void> | null = null;
  /** Engines whose login changed while a read was on its way: that read may hold the old login's numbers. */
  private readonly changedLogins = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private soon: ReturnType<typeof setTimeout> | null = null;

  constructor(options: LimitClockOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.loadHolds();
  }

  /** The reset a limit-reset automation for this engine waits for: a refusal's own time unless usage shows a later
   * window still at its limit; otherwise the usage's. It may have passed, which means the limit has reset. */
  resetAt(engine: string, model?: string): number | null {
    const refused = this.guessed.has(engine) ? null : this.refusal(engine);
    const usage = this.meterFor(engine, model);
    if (refused === null) return usage?.resetsAt ?? null;
    return usage?.blocked && usage.resetsAt !== null && usage.resetsAt > refused ? usage.resetsAt : refused;
  }

  /** Until when this engine refuses work, as far as is known; null when it should be working. With `model`, for that
   * model: OpenCode's usage meter is the Go subscription's, so at its limit Zen's free models still run. */
  blockedUntil(engine: string, model?: string): number | null {
    const now = this.now();
    const refused = this.refusal(engine);
    const usage = this.meterFor(engine, model);
    const until = Math.max(refused ?? 0, usage?.blocked && usage.resetsAt !== null ? usage.resetsAt : 0);
    return until > now ? until : null;
  }

  /** The engine's usage reading when its meter covers `model` (every model when none is named): OpenCode's meter is
   * the Go subscription's and never covers Zen's free models. */
  private meterFor(engine: string, model?: string): EngineLimit | undefined {
    const usage = this.reading(engine);
    return usage?.driver !== "opencode" || !model || (typedOpenCodeModel(model) ?? model).startsWith(OPENCODE_GO_MODEL_PREFIX) ? usage : undefined;
  }

  limit(engine: string): EngineLimit | undefined {
    return this.report().engines.find((candidate) => candidate.engine === engine);
  }

  report(): EngineLimitsReport {
    const engines = new Map([...this.usage].filter(([engine]) => this.reading(engine)));
    for (const engine of this.refusals.keys()) {
      const until = this.blockedUntil(engine);
      const known = engines.get(engine);
      if (until === null) continue;
      const limit: EngineLimit = { ...(known ?? this.unnamed(engine)), blocked: true, usedPercent: 100, resetsAt: this.guessed.has(engine) ? known?.resetsAt ?? null : until };
      if (!known?.blocked) limit.held = true;
      engines.set(engine, limit);
    }
    return { checkedAt: this.checkedAt, engines: [...engines.values()].map((limit) => this.withAccount(limit)) };
  }

  private withAccount(limit: EngineLimit): EngineLimit {
    const email = this.options.email?.(limit.engine), savedResets = this.options.savedResets?.(limit.engine);
    return { ...limit, ...(email ? { email } : {}), ...(savedResets ? { savedResets } : {}) };
  }

  /** A usage reading counts only while its account's usage is read: one taken before its meter was turned off (or a
   * report fetched before that) says nothing now. A refusal's hold is kept apart and still counts. */
  private reading(engine: string): EngineLimit | undefined {
    const usage = this.usage.get(engine);
    return usage && !this.options.accounts().some((account) => account.id === engine && account.noUsage) ? usage : undefined;
  }

  /** Every runtime event, with the engine its turn runs on when known: a refusal holds the engine, and a turn that
   * works on it afterwards ends the hold, since the account plainly has room again (another model, plan or account). */
  noteRuntimeEvent(engine: string | undefined, event: RuntimeEvent): void {
    this.lastTurnAt = this.now();
    if (event.type === "turn.started" && engine) this.turnEngines.set(event.threadId, engine);
    else if (event.type === "runtime.error") {
      const refused = engine ?? this.turnEngines.get(event.threadId);
      // One model's own limit leaves the engine's other models working: only that model is held (host/limit-takeover).
      if (event.limit === "engine") this.noteLimit(refused, event.limitResetsAt);
      else if (event.limit === undefined) this.noteRefusal(refused, event.limitResetsAt);
    }
    else if (event.type === "turn.completed" || event.type === "session.exited") {
      const ran = this.turnEngines.get(event.threadId) ?? engine;
      this.turnEngines.delete(event.threadId);
      if (event.type === "turn.completed" && event.ok && ran) this.release(ran);
    }
  }

  /** The engine's own usage limit refused a turn: held until the reset it named, or for an hour after this refusal when
   * it named none (a guess, never shown as a reset time). A reset already past (a stale window, a skewed clock) names
   * none: the refusal still holds the engine, so the next turn does not go there again at once. */
  noteLimit(engine: string | undefined, resetsAt: number | undefined): void {
    if (resetsAt !== undefined && resetsAt > this.now()) return this.noteRefusal(engine, resetsAt);
    // A reset the engine named still stands: a refusal that names none never shortens it.
    if (!engine || ((this.refusal(engine) ?? 0) > this.now() && !this.guessed.has(engine))) return;
    this.hold(engine, this.now() + UNNAMED_LIMIT_MS, true);
  }

  /** A turn on this engine was refused by its usage limit; `resetsAt` is when the engine said it resets. */
  noteRefusal(engine: string | undefined, resetsAt: number | undefined): void {
    if (!engine || resetsAt === undefined || !Number.isFinite(resetsAt) || resetsAt <= this.now()) return;
    // Without this refresh, a usage read between two refusals would end the hold.
    if (this.refusals.get(engine) === resetsAt && !this.guessed.has(engine)) { this.heldAt.set(engine, this.now()); this.saveHolds(); return; }
    this.hold(engine, resetsAt, false);
  }

  private hold(engine: string, until: number, guessed: boolean): void {
    if (guessed) this.guessed.add(engine);
    else this.guessed.delete(engine);
    const sameWindow = Math.abs((this.refusals.get(engine) ?? 0) - until) <= SAME_RESET_MS;
    const peak = Math.max(usedAtHold(this.usage.get(engine), until) ?? 0, sameWindow ? this.peaks.get(engine) ?? 0 : 0);
    if (peak > 0) this.peaks.set(engine, peak);
    else this.peaks.delete(engine);
    this.ended.delete(engine);
    this.refusals.set(engine, until);
    this.heldAt.set(engine, this.now());
    this.saveHolds();
    this.options.onChange?.();
    if (this.soon) clearTimeout(this.soon);
    this.soon = setTimeout(() => { this.soon = null; void this.refresh(true); }, SOON_AFTER_REFUSAL_MS);
    this.soon.unref?.();
  }

  noteUsage(report: PlanUsageReport): void {
    const next = new Map<string, EngineLimit>();
    const fetchedAt = Date.parse(report.fetchedAt);
    const early: string[] = [];
    let changed = false;
    for (const row of report.providers) {
      const limit = engineLimitFromUsage(row);
      if (!limit) continue;
      next.set(limit.engine, limit);
      const resetEarly = this.earlyReset(row, limit, fetchedAt);
      if (resetEarly === "held") changed = true;
      if (resetEarly) early.push(limit.engine);
    }
    if (changed) this.saveHolds();
    this.usage = next;
    this.checkedAt = this.now();
    for (const engine of early) this.options.onEarlyReset?.(engine);
    this.options.onChange?.();
  }

  /** Whether this reading shows the engine's limit reset before its time: "held" when that ended a refusal's hold, "open"
   * when no hold was left to end. A reading from before the hold says nothing. */
  private earlyReset(row: PlanProviderRow, limit: EngineLimit, fetchedAt: number): "held" | "open" | null {
    const engine = limit.engine;
    const refused = this.guessed.has(engine) ? undefined : this.refusals.get(engine);
    const ended = this.ended.get(engine);
    if (ended && ended.until <= this.now()) this.ended.delete(engine);
    const until = refused ?? this.ended.get(engine)?.until;
    if (until === undefined) {
      const before = this.reading(engine);
      return !this.refusals.has(engine) && before?.blocked && before.resetsAt !== null && before.resetsAt > this.now() && holdGone(row, limit, before.resetsAt, 100) ? "open" : null;
    }
    if (fetchedAt < ((refused === undefined ? this.ended.get(engine)?.heldAt : this.heldAt.get(engine)) ?? 0)) return null;
    if (holdGone(row, limit, until, this.peaks.get(engine))) {
      this.refusals.delete(engine);
      this.heldAt.delete(engine);
      this.peaks.delete(engine);
      this.ended.delete(engine);
      return refused === undefined ? "open" : "held";
    }
    const used = usedAtHold(limit, until);
    if (used !== undefined && used > (this.peaks.get(engine) ?? 0)) {
      this.peaks.set(engine, used);
      if (refused !== undefined) this.saveHolds();
    }
    return null;
  }

  /** The person's "Try again now": the engine's hold ends at once, so the next turn goes to it. A refusal holds it again. */
  release(engine: string): boolean {
    const until = this.refusals.get(engine);
    if (until === undefined) return false;
    if (until > this.now() && !this.guessed.has(engine)) this.ended.set(engine, { until, heldAt: this.heldAt.get(engine) ?? 0 });
    this.refusals.delete(engine);
    this.guessed.delete(engine);
    this.heldAt.delete(engine);
    this.saveHolds();
    this.options.onChange?.();
    return true;
  }

  /** A saved reset emptied the account's windows: neither the hold nor the usage read before it says anything now. */
  wasReset(engine: string): void {
    this.usage.delete(engine);
    if (!this.release(engine)) this.options.onChange?.();
  }

  /** Another login may be another account: its usage is read again the next time someone looks. */
  loginChanged(engine: string): void {
    if (this.loading) this.changedLogins.add(engine);
    this.forgetUsage([engine]);
    this.options.onChange?.();
  }

  private forgetUsage(engines: Iterable<string>): void {
    for (const engine of engines) this.usage.delete(engine);
    this.checkedAt = 0;
    clearPlanUsageCache();
  }

  /** Reads usage again when what is known is older than `maxAgeMs`; one read at a time. */
  async ensureFresh(maxAgeMs = LIMIT_POLL_MS): Promise<void> {
    if (this.now() - this.checkedAt < maxAgeMs) return;
    await this.refresh(false);
  }

  async refresh(force: boolean): Promise<void> {
    if (this.loading) return this.loading;
    // An engine whose usage holds nothing here (engineLimitFromUsage) is not asked for it.
    const accounts = this.options.accounts().filter((account) => REPORTED_DRIVERS.has(account.driver));
    this.loading = (async () => {
      try {
        if (!accounts.length) { this.checkedAt = this.now(); this.failures = 0; return; }
        const report = await this.load(accounts, force);
        this.options.history?.record(report);
        // No account answered (offline, a laptop just woke): a quiet home tries again in minutes, not in an hour.
        this.failures = report.providers.length && report.providers.every((row) => !row.ok) ? this.failures + 1 : 0;
        this.noteUsage(this.changedLogins.size ? { ...report, providers: report.providers.filter((row) => !this.changedLogins.has(row.id)) } : report);
      } catch {
        this.checkedAt = this.now();
        this.failures += 1;
      }
    })().finally(() => {
      this.loading = null;
      if (this.changedLogins.size) this.forgetUsage(this.changedLogins);
      this.changedLogins.clear();
    });
    return this.loading;
  }

  start(): void {
    if (this.timer) return;
    // While an engine is held its usage is read again too, so a limit that reset early ends the hold: every few minutes
    // while turns run, else just after each known reset and hourly (limit-poll.ts), so a quiet home reads nothing more.
    // While turns run, the usage history also claims a read every fifteen minutes.
    this.timer = setInterval(() => {
      if (this.holding() || this.options.waiting?.()) {
        if (limitReadDue({ now: this.now(), checkedAt: this.checkedAt, lastTurnAt: this.lastTurnAt, resets: this.knownResets(), failures: this.failures })) void this.refresh(false);
      } else if (this.now() - this.lastTurnAt < LIMIT_ACTIVE_MS && this.options.history?.claim()) void this.refresh(false);
    }, 60_000);
    this.timer.unref?.();
  }

  /** Every reset time known now: the holds' and each usage window's. */
  private knownResets(): number[] {
    const resets = [...this.refusals.values()];
    for (const limit of this.usage.values()) for (const window of limit.windows ?? []) if (window.resetsAt !== null) resets.push(window.resetsAt);
    return resets;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.soon) clearTimeout(this.soon);
    this.timer = this.soon = null;
  }

  private load(accounts: PlanAccount[], force: boolean): Promise<PlanUsageReport> {
    if (this.options.loadUsage) return this.options.loadUsage(accounts, force);
    const fixture = process.env.SEIRA_TEST_PLAN_USAGE_FILE;
    if (fixture) return Promise.resolve(fixtureUsage(fixture, this.now()));
    return loadPlanUsage({ accounts, refresh: force });
  }

  /** Whether any hold is still live; reading each one drops a hold that ran out, so polling stops with the last. */
  private holding(): boolean {
    return [...this.refusals.keys()].some((engine) => this.refusal(engine) !== null);
  }

  private refusal(engine: string): number | null {
    const at = this.refusals.get(engine);
    if (at === undefined) return null;
    if (at < this.now() - REFUSAL_GRACE_MS) {
      this.refusals.delete(engine);
      this.guessed.delete(engine);
      this.saveHolds();
      return null;
    }
    return at;
  }

  /** The holds a restart left, without the ones already past. */
  private loadHolds(): void {
    if (!this.options.file) return;
    let saved: unknown;
    try { saved = JSON.parse(readFileSync(this.options.file, "utf8")); } catch { return; }
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return;
    for (const [engine, hold] of Object.entries(saved as Record<string, { until?: unknown; guessed?: unknown; heldAt?: unknown; peak?: unknown } | null>)) {
      const until = hold?.until;
      if (typeof until !== "number" || !Number.isFinite(until) || until < this.now() - REFUSAL_GRACE_MS) continue;
      this.refusals.set(engine, until);
      if (hold?.guessed === true) this.guessed.add(engine);
      if (typeof hold?.peak === "number" && Number.isFinite(hold.peak)) this.peaks.set(engine, hold.peak);
      // A file from before heldAt was kept: only a usage read made after this start can end the hold.
      const heldAt = hold?.heldAt;
      this.heldAt.set(engine, typeof heldAt === "number" && Number.isFinite(heldAt) ? heldAt : this.now());
    }
  }

  private saveHolds(): void {
    if (!this.options.file) return;
    const holds = Object.fromEntries([...this.refusals].map(([engine, until]) => [engine, { until, guessed: this.guessed.has(engine), heldAt: this.heldAt.get(engine) ?? this.now(), ...(this.peaks.has(engine) ? { peak: this.peaks.get(engine) } : {}) }]));
    try {
      writeFileAtomic(this.options.file, JSON.stringify(holds), { mode: 0o600 });
    } catch (error) {
      console.error(`limit holds: could not save: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private unnamed(engine: string): EngineLimit {
    const account = this.options.accounts().find((candidate) => candidate.id === engine);
    return { engine, name: account?.name ?? engine, driver: account && REPORTED_DRIVERS.has(account.driver) ? account.driver as Driver : "claude", window: null, usedPercent: null, resetsAt: null, blocked: false };
  }
}

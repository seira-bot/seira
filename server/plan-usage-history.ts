// The highest use of each plan window, kept across resets: the provider reports only the window open now. A read is
// kept at most once every SAMPLE_MS, and a window that reset more than KEEP_MS ago is dropped.
import { readFileSync } from "node:fs";
import type { PlanHistory, PlanHistoryKind, PlanHistoryWindow } from "../shared/plan-usage-history.ts";
import { writeFileAtomic } from "./atomic.ts";
import type { PlanUsageReport } from "./plan-usage.ts";

export const SAMPLE_MS = 15 * 60_000;
export const KEEP_MS = 90 * 86_400_000;
const KINDS: readonly PlanHistoryKind[] = ["fiveHour", "weekly"];
const LENGTH_MS: Record<PlanHistoryKind, number> = { fiveHour: 5 * 3_600_000, weekly: 7 * 86_400_000 };
/** Two reads of one window can name resets this far apart (a reset given in seconds from now); the next window of
 * either kind resets at least five hours later. */
const SAME_WINDOW_MS = 60 * 60_000;

interface Kept {
  provider: string;
  name: string;
  driver: string;
  kind: PlanHistoryKind;
  resetsAt: number;
  peak: number;
  seenAt: number;
}

interface Saved {
  sampledAt: number;
  windows: Kept[];
}

function parse(raw: unknown): Saved {
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const windows = (Array.isArray(record.windows) ? record.windows : []).filter((entry): entry is Kept => {
    const kept = entry as Partial<Kept> | null;
    return Boolean(kept) && typeof kept!.provider === "string" && typeof kept!.name === "string" && typeof kept!.driver === "string"
      && KINDS.includes(kept!.kind as PlanHistoryKind) && Number.isFinite(kept!.resetsAt) && Number.isFinite(kept!.peak) && Number.isFinite(kept!.seenAt);
  });
  return { sampledAt: Number.isFinite(record.sampledAt) ? record.sampledAt as number : 0, windows };
}

export class PlanUsageHistory {
  private readonly file: string | undefined;
  private readonly now: () => number;
  private saved: Saved | null = null;
  /** The last read claimed for this history, kept or not: a failing read is not tried again every minute. */
  private triedAt = 0;

  constructor(options: { file?: string; now?: () => number } = {}) {
    this.file = options.file;
    this.now = options.now ?? Date.now;
  }

  private load(): Saved {
    if (this.saved) return this.saved;
    let raw: unknown = null;
    if (this.file) try { raw = JSON.parse(readFileSync(this.file, "utf8")); } catch { raw = null; }
    this.saved = parse(raw);
    return this.saved;
  }

  private since(at: number): boolean {
    const age = this.now() - at;
    return age < 0 || age >= SAMPLE_MS;
  }

  /** True, at most once every SAMPLE_MS, when a read made now for this history would be kept. */
  claim(): boolean {
    if (!this.since(Math.max(this.load().sampledAt, this.triedAt))) return false;
    this.triedAt = this.now();
    return true;
  }

  /** Keeps a report's windows when the last kept read is SAMPLE_MS old; false when it kept nothing. */
  record(report: PlanUsageReport): boolean {
    if (!this.since(this.load().sampledAt)) return false;
    const now = this.now();
    const saved = this.load();
    let seen = false;
    for (const row of report.providers) {
      if (!row.ok) continue;
      for (const kind of KINDS) {
        const window = row[kind];
        const resetsAt = window.available && window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
        if (window.usedPercent === null || !Number.isFinite(window.usedPercent) || !Number.isFinite(resetsAt)) continue;
        seen = true;
        const used = Math.min(100, Math.max(0, window.usedPercent));
        const kept = saved.windows.findLast((entry) => entry.provider === row.id && entry.kind === kind);
        if (kept && Math.abs(kept.resetsAt - resetsAt) <= SAME_WINDOW_MS) {
          kept.peak = Math.max(kept.peak, used);
          kept.resetsAt = resetsAt;
          kept.seenAt = now;
          kept.name = row.name;
        } else {
          saved.windows.push({ provider: row.id, name: row.name, driver: row.driver, kind, resetsAt, peak: used, seenAt: now });
        }
      }
    }
    if (!seen) return false;
    saved.sampledAt = now;
    saved.windows = saved.windows.filter((entry) => entry.resetsAt >= now - KEEP_MS);
    this.save(saved);
    return true;
  }

  /** The windows that overlap the period, oldest reset first. */
  windows(range: { from: Date; to: Date }): PlanHistory {
    const from = range.from.getTime(), to = range.to.getTime();
    const windows: PlanHistoryWindow[] = this.load().windows
      .filter((entry) => entry.resetsAt > from && entry.resetsAt - LENGTH_MS[entry.kind] <= to)
      .sort((a, b) => a.resetsAt - b.resetsAt)
      .map((entry) => ({
        provider: entry.provider, name: entry.name, driver: entry.driver, kind: entry.kind,
        resetsAt: new Date(entry.resetsAt).toISOString(), peakPercent: Math.round(entry.peak * 10) / 10, seenAt: new Date(entry.seenAt).toISOString(),
      }));
    return { from: range.from.toISOString(), to: range.to.toISOString(), windows };
  }

  private save(saved: Saved): void {
    if (!this.file) return;
    try {
      writeFileAtomic(this.file, JSON.stringify(saved), { mode: 0o600 });
    } catch (error) {
      console.error(`plan usage history: could not save: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

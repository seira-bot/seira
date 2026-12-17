import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LimitResetClock } from "./limit-resets.ts";
import { KEEP_MS, PlanUsageHistory, SAMPLE_MS } from "./plan-usage-history.ts";
import { parseClaudeUsage, type PlanProviderRow, type PlanUsageReport } from "./plan-usage.ts";
import type { RuntimeEvent } from "../shared/runtime-events.ts";

const NOW = Date.parse("2026-12-10T10:00:00Z");
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const iso = (at: number) => new Date(at).toISOString();
const claude = (fiveHour: [number, number], weekly: [number, number]): PlanProviderRow => ({
  id: "claude", name: "Claude", driver: "claude", ok: true, error: null, ...parseClaudeUsage({
    five_hour: { utilization: fiveHour[0], resets_at: iso(fiveHour[1]) },
    seven_day: { utilization: weekly[0], resets_at: iso(weekly[1]) },
  }),
});
const report = (...providers: PlanProviderRow[]): PlanUsageReport => ({ fetchedAt: iso(Date.now()), providers });
const all = (history: PlanUsageHistory) => history.windows({ from: new Date(0), to: new Date(NOW + 400 * DAY) }).windows;

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function clock(start = NOW) {
  const at = { now: start };
  return { at, now: () => at.now };
}

describe("plan usage history", () => {
  it("keeps one read every fifteen minutes, and the highest use of each window", () => {
    const time = clock();
    const history = new PlanUsageHistory({ now: time.now });
    expect(history.record(report(claude([10, NOW + 2 * HOUR], [40, NOW + 3 * DAY])))).toBe(true);
    time.at.now += 5 * MINUTE;
    expect(history.record(report(claude([30, NOW + 2 * HOUR], [45, NOW + 3 * DAY]))), "too soon").toBe(false);
    time.at.now = NOW + SAMPLE_MS;
    expect(history.record(report(claude([25, NOW + 2 * HOUR + 30_000], [44, NOW + 3 * DAY])))).toBe(true);
    const weekly = all(history).filter((window) => window.kind === "weekly");
    const fiveHour = all(history).filter((window) => window.kind === "fiveHour");
    expect(weekly).toEqual([{ provider: "claude", name: "Claude", driver: "claude", kind: "weekly", resetsAt: iso(NOW + 3 * DAY), peakPercent: 44, seenAt: iso(NOW + SAMPLE_MS) }]);
    expect(fiveHour.map((window) => window.peakPercent), "a reset named seconds later is the same window").toEqual([25]);
  });

  it("starts a new window at each reset", () => {
    const time = clock();
    const history = new PlanUsageHistory({ now: time.now });
    history.record(report(claude([90, NOW + HOUR], [70, NOW + DAY])));
    time.at.now = NOW + 2 * DAY;
    history.record(report(claude([5, NOW + 2 * DAY + 4 * HOUR], [3, NOW + 8 * DAY])));
    expect(all(history).filter((window) => window.kind === "weekly").map((window) => [window.resetsAt, window.peakPercent])).toEqual([
      [iso(NOW + DAY), 70],
      [iso(NOW + 8 * DAY), 3],
    ]);
  });

  it("drops windows that reset more than ninety days ago", () => {
    const time = clock();
    const history = new PlanUsageHistory({ now: time.now });
    history.record(report(claude([50, NOW + HOUR], [60, NOW + DAY])));
    time.at.now = NOW + DAY + KEEP_MS + MINUTE;
    history.record(report(claude([5, time.at.now + HOUR], [1, time.at.now + 6 * DAY])));
    expect(all(history).map((window) => window.resetsAt)).toEqual([iso(time.at.now + HOUR), iso(time.at.now + 6 * DAY)]);
  });

  it("keeps nothing, and no file, when no plan reports its use", () => {
    const dir = mkdtempSync(join(tmpdir(), "seira-plan-history-"));
    dirs.push(dir);
    const file = join(dir, "plan-usage-history.json");
    const history = new PlanUsageHistory({ file, now: () => NOW });
    expect(history.record(report())).toBe(false);
    expect(history.record(report({ ...claude([10, NOW + HOUR], [10, NOW + DAY]), ok: false, error: "Sign in again in Claude" }))).toBe(false);
    expect(history.record(report({ ...claude([10, NOW + HOUR], [10, NOW + DAY]), fiveHour: { available: false, usedPercent: null, remainingPercent: null, resetsAt: null }, weekly: { available: true, usedPercent: 10, remainingPercent: 90, resetsAt: null } }))).toBe(false);
    expect(all(history)).toEqual([]);
    expect(() => readFileSync(file, "utf8")).toThrow();
  });

  it("survives a restart, and lists only the windows the period touches", () => {
    const dir = mkdtempSync(join(tmpdir(), "seira-plan-history-"));
    dirs.push(dir);
    const file = join(dir, "plan-usage-history.json");
    const time = clock();
    new PlanUsageHistory({ file, now: time.now }).record(report(claude([20, NOW + HOUR], [30, NOW + 2 * DAY])));
    const again = new PlanUsageHistory({ file, now: time.now });
    expect(again.claim(), "a read was kept just now").toBe(false);
    const day = (offset: number) => new Date(NOW + offset * DAY);
    expect(again.windows({ from: day(1), to: day(1) }).windows.map((window) => window.kind), "the week covers it; the five hours ended").toEqual(["weekly"]);
    expect(again.windows({ from: day(3), to: day(5) }).windows).toEqual([]);
    expect(again.windows({ from: day(-10), to: day(-6) }).windows, "before the week began").toEqual([]);
  });

  it("claims one read every fifteen minutes, even when the read fails", () => {
    const time = clock();
    const history = new PlanUsageHistory({ now: time.now });
    expect(history.claim()).toBe(true);
    time.at.now += MINUTE;
    expect(history.claim(), "the claimed read failed: not tried again each minute").toBe(false);
    time.at.now += SAMPLE_MS;
    expect(history.claim()).toBe(true);
  });
});

describe("the limit clock and the plan usage history", () => {
  const accounts = [{ id: "claude", name: "Claude", driver: "claude" as const, environment: {} }];
  const turnEvent = (threadId: string): RuntimeEvent => ({ eventId: "e", provider: "claudeAgent", createdAt: iso(Date.now()), threadId, type: "turn.started" }) as RuntimeEvent;

  it("reads usage every fifteen minutes while turns run, and nothing on a quiet home", async () => {
    vi.useFakeTimers({ now: NOW });
    const loadUsage = vi.fn(async () => report(claude([10, NOW + 2 * HOUR], [40, NOW + 3 * DAY])));
    const history = new PlanUsageHistory();
    const instance = new LimitResetClock({ accounts: () => accounts, loadUsage, history });
    instance.start();
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(loadUsage, "no turns ran").not.toHaveBeenCalled();
    for (let minute = 0; minute < 60; minute++) {
      instance.noteRuntimeEvent("claude", turnEvent(`t${minute}`));
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    expect(loadUsage).toHaveBeenCalledTimes(4);
    expect(all(history).map((window) => window.kind)).toEqual(["fiveHour", "weekly"]);
    loadUsage.mockClear();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(loadUsage, "turns stopped").toHaveBeenCalledTimes(1);
    instance.stop();
  });
});

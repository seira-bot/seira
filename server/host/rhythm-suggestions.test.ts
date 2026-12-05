import { describe, expect, it } from "vitest";

import type { Routine } from "../routines.ts";
import type { FirstAsk } from "./owner-rhythm-stats.ts";
import { busiestWindow, habitKey, habits, lastWeekdays, runsInWindow } from "./rhythm-suggestions.ts";

const NOW = Date.parse("2026-12-03T06:30:00Z");
// Minutes after 4:00: 09:10 is 310.
const at = (clock: string): number => (Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3)) - 240);
const cron = (botId: string, expression: string, enabled = true): Routine => ({ id: `r-${botId}-${expression}`, botId, enabled, schedule: { type: "cron", expression, timeZone: "UTC" } }) as unknown as Routine;
const asks = (botId: string, clocks: string[]): FirstAsk[] => lastWeekdays("2026-12-03").flatMap((day, index) => (clocks[index] ? [{ day, botId, minute: at(clocks[index]!) }] : []));
const find = (firsts: FirstAsk[], extra: Partial<Parameters<typeof habits>[0]> = {}) =>
  habits({ firsts, today: "2026-12-03", now: NOW, timeZone: "UTC", declined: () => false, known: () => true, routines: [], ...extra });

describe("the last weekdays", () => {
  it("are the 7 weekdays before today, newest first, skipping weekends", () => {
    expect(lastWeekdays("2026-12-03")).toEqual(["2026-12-02", "2026-12-01", "2026-11-30", "2026-11-27", "2026-11-26", "2026-11-25", "2026-11-24"]);
    expect(lastWeekdays("2026-12-07")[0]).toBe("2026-12-04");
  });
});

describe("the busiest 60-minute window", () => {
  it("holds the most minutes, and the earliest wins a tie", () => {
    expect(busiestWindow([at("09:10"), at("09:20"), at("09:50"), at("14:00")])).toEqual({ start: at("09:10"), days: 3 });
    expect(busiestWindow([at("09:00"), at("12:00")])).toEqual({ start: at("09:00"), days: 1 });
    expect(busiestWindow([])).toBeNull();
    expect(busiestWindow([at("09:00"), at("10:00")])).toEqual({ start: at("09:00"), days: 1 });
  });
});

describe("habits worth offering", () => {
  it("needs the first message in one 60-minute window on at least 4 of the last 7 weekdays", () => {
    expect(find(asks("bot-a", ["09:10", "09:20", "09:30", "09:55", "14:00", "16:00", "11:00"]))).toEqual([{ botId: "bot-a", start: at("09:10"), end: at("09:10") + 60, days: 4 }]);
    expect(find(asks("bot-a", ["09:10", "09:20", "09:30", "10:55", "14:00", "16:00", "11:00"]))).toEqual([]);
  });

  it("counts only the last 7 weekdays", () => {
    const old: FirstAsk[] = ["2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13"].map((day) => ({ day, botId: "bot-a", minute: at("09:10") }));
    expect(find(old)).toEqual([]);
  });

  it("is left out where a bot's enabled routine runs in the window, and kept where it does not", () => {
    const firsts = asks("bot-a", ["09:10", "09:20", "09:30", "09:40", "09:50"]);
    expect(find(firsts, { routines: [cron("bot-a", "30 9 * * 1-5")] })).toEqual([]);
    expect(find(firsts, { routines: [cron("bot-a", "30 9 * * 1-5", false)] })).toHaveLength(1);
    expect(find(firsts, { routines: [cron("bot-b", "30 9 * * 1-5")] })).toHaveLength(1);
    expect(find(firsts, { routines: [cron("bot-a", "30 15 * * 1-5")] })).toHaveLength(1);
    expect(find(firsts, { routines: [cron("bot-a", "30 9 * * 0,6")] })).toHaveLength(1);
  });

  it("is left out for a bot the owner turned down, and for a bot that is gone", () => {
    const firsts = asks("bot-a", ["09:10", "09:20", "09:30", "09:40", "09:50"]);
    expect(find(firsts, { declined: (key) => key === habitKey("bot-a") })).toEqual([]);
    expect(find(firsts, { known: () => false })).toEqual([]);
  });

  it("puts the strongest habit first", () => {
    const firsts = [...asks("bot-a", ["09:10", "09:20", "09:30", "09:40"]), ...asks("bot-b", ["07:10", "07:20", "07:30", "07:40", "07:50"])];
    expect(find(firsts).map((habit) => habit.botId)).toEqual(["bot-b", "bot-a"]);
  });
});

describe("a routine in a window", () => {
  const window = { start: at("09:00"), end: at("10:00") };
  it("is found for an interval routine with no limits that ticks within the hour, and not for a disabled or a check routine", () => {
    const every30 = { id: "r", botId: "bot-a", enabled: true, schedule: { type: "interval", everyMinutes: 30, anchorAt: NOW } } as unknown as Routine;
    expect(runsInWindow([every30], "bot-a", window, NOW, "UTC")).toBe(true);
    expect(runsInWindow([{ ...every30, enabled: false } as Routine], "bot-a", window, NOW, "UTC")).toBe(false);
    expect(runsInWindow([{ ...every30, checks: ["mail"] } as unknown as Routine], "bot-a", window, NOW, "UTC")).toBe(false);
  });
  it("ignores one-off routines", () => {
    const once = { id: "r", botId: "bot-a", enabled: true, schedule: { type: "once", at: Date.parse("2026-12-04T09:15:00Z") } } as unknown as Routine;
    expect(runsInWindow([once], "bot-a", window, NOW, "UTC")).toBe(false);
  });
});

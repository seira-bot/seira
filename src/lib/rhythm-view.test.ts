import { beforeEach, describe, expect, it } from "vitest";
import { setLocale } from "@/lib/i18n";
import { briefValue, dayLabel, heatLevel, hourRanges, hoursValue, learningLine, minuteLabel, stripCells, stripHasUse, stripShare, timeOfDayValue, weekdayNames, whyDays, whyTimeOfDay } from "./rhythm-view";

beforeEach(() => setLocale("en"));

/** Newer ICU puts a narrow no-break space before AM and PM. */
const plain = (text: string) => text.replaceAll("\u202f", " ");

describe("rhythm view", () => {
  it("writes a local minute as a clock time whatever the device's zone", () => {
    expect(plain(minuteLabel(7 * 60 + 10, "en-US"))).toBe("7:10 AM");
    expect(plain(minuteLabel(18 * 60, "en-US"))).toBe("6:00 PM");
  });

  it("joins hours in a row into one span", () => {
    expect(plain(hourRanges([9, 10, 11, 15], "en-US"))).toBe("9 AM to 12 PM, 3 PM to 4 PM");
    expect(plain(hourRanges([23], "en-US"))).toBe("11 PM to 12 AM");
    expect(hourRanges([], "en-US")).toBe("");
    expect(hoursValue(undefined)).toBeNull();
    expect(hoursValue([])).toBeNull();
  });

  it("gives weekdays and weekends apart, and nothing without a time", () => {
    expect(plain(timeOfDayValue({ weekday: 430, weekend: 520, weekdayDays: 8, weekendDays: 3 }, "en-US")!)).toBe("7:10 AM weekdays, 8:40 AM weekends");
    expect(plain(timeOfDayValue({ weekday: 430, weekdayDays: 8, weekendDays: 1 }, "en-US")!)).toBe("7:10 AM weekdays");
    expect(plain(timeOfDayValue({ weekday: 430, weekend: 430, weekdayDays: 8, weekendDays: 3 }, "en-US")!)).toBe("7:10 AM");
    expect(timeOfDayValue({ weekdayDays: 0, weekendDays: 0 })).toBeNull();
    expect(timeOfDayValue(undefined)).toBeNull();
  });

  it("says how many more days the rhythm needs, one or many", () => {
    expect(learningLine(1)).toBe("Learning your rhythm · 1 more day of use");
    expect(learningLine(3)).toBe("Learning your rhythm · 3 more days of use");
  });

  it("states the brief's time and why, in the person's zone", () => {
    const at = Date.UTC(2026, 11, 3, 0, 5);
    expect(plain(briefValue({ timeZone: "Asia/Jakarta", morning: { at, basis: "rhythm" } }, "en-US")!)).toBe("7:05 AM · from when you usually start");
    expect(plain(briefValue({ timeZone: "Asia/Jakarta", morning: { at: Date.UTC(2026, 11, 3, 1, 0), basis: "default" } }, "en-US")!)).toBe("8:00 AM until Seira learns your rhythm");
    expect(briefValue({ timeZone: "Not/AZone", morning: { at, basis: "default" } }, "en-US")).toMatch(/until Seira learns/);
    expect(briefValue({})).toBeNull();
  });

  it("counts the days behind a value", () => {
    expect(whyDays({ daysCounted: 9 })).toBe("Days counted: 9 of the last 14.");
    expect(whyTimeOfDay({ weekday: 1, weekdayDays: 7, weekendDays: 2 }, { daysCounted: 9 })).toBe("Weekdays counted: 7. Weekend days counted: 2.");
    expect(whyTimeOfDay({ weekday: 1, weekend: 1, weekdayDays: 7, weekendDays: 2 }, { daysCounted: 9 })).toBe("Days counted: 9 of the last 14.");
    expect(whyTimeOfDay(undefined, { daysCounted: 9 })).toBe("Days counted: 9 of the last 14.");
  });

  it("grades the heat map in five steps", () => {
    expect([0, 0.01, 0.25, 0.26, 0.5, 0.75, 0.76, 1].map(heatLevel)).toEqual([0, 1, 1, 2, 2, 3, 4, 4]);
    expect(heatLevel(Number.NaN)).toBe(0);
  });

  it("names the week from Sunday and sums a row up for a screen reader", () => {
    expect(weekdayNames("en-US")).toEqual(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);
    const row = Array.from({ length: 24 }, (_, hour) => (hour === 9 ? 0.8 : 0.1));
    expect(plain(dayLabel("Mon", row, "en-US"))).toBe("Mon: most active around 9 AM");
    expect(dayLabel("Tue", Array.from({ length: 24 }, () => 0), "en-US")).toBe("Tue: no use yet");
    expect(dayLabel("Wed", undefined)).toBe("Wed: no use yet");
  });

  it("reads today's strip as 96 slots from 4:00", () => {
    const today = "aat-m".padEnd(96, "-");
    const cells = stripCells(today);
    expect(cells).toHaveLength(96);
    expect(cells.slice(0, 5)).toEqual(["active", "active", "typing", "none", "meeting"]);
    expect(stripCells("")).toHaveLength(96);
    expect(stripHasUse(today)).toBe(true);
    expect(stripHasUse("-".repeat(96))).toBe(false);
    expect(stripShare(4)).toBe(0);
    expect(stripShare(12)).toBeCloseTo(32 / 96, 5);
    expect(stripShare(0)).toBeCloseTo(80 / 96, 5);
  });
});

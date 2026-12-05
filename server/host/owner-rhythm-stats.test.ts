import { describe, expect, it } from "vitest";

import { emptyDay, summarize, withSlot, type RhythmDay } from "./owner-rhythm-stats.ts";

const dayOf = (slots: number[], extra: Partial<RhythmDay> = {}): RhythmDay => ({
  ...emptyDay("2026-12-03"), active: slots.reduce((mask, slot) => withSlot(mask, slot), emptyDay("2026-12-03").active), ...extra,
});
const summary = (day: RhythmDay) => summarize({ days: [day], firsts: [], quick: [] }, "2026-12-03");
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, index) => from + index);

describe("the first active time after a morning brief", () => {
  it("skips the 30 minutes after the brief's slot when another slot exists", () => {
    expect(summary(dayOf([15, 16, 20, 21, 22], { brief: 15 })).firstActive?.weekday).toBe((20 * 15 + 240) % 1440);
  });

  it("uses the first slot when it comes before the brief", () => {
    expect(summary(dayOf([10, 15, 16, 17], { brief: 15 })).firstActive?.weekday).toBe((10 * 15 + 240) % 1440);
  });

  it("uses the first slot of a day with no recorded brief", () => {
    expect(summary(dayOf([15, 16, 20, 21])).firstActive?.weekday).toBe((15 * 15 + 240) % 1440);
  });
});

describe("the last active time", () => {
  it("wraps the quiet after the last slot to the first slot", () => {
    const slots = [...range(12, 59), ...range(66, 95)];
    expect(summary(dayOf(slots)).lastActive?.weekday).toBe((96 * 15 + 240) % 1440);
  });

  it("still ends at the slot before the longest quiet stretch inside the day", () => {
    expect(summary(dayOf(range(12, 59))).lastActive?.weekday).toBe((60 * 15 + 240) % 1440);
  });
});

describe("the counts when weekdays and weekends are not split", () => {
  it("keeps one median and counts each kind of day", () => {
    const days = ["2026-11-23", "2026-11-24", "2026-11-28"].map((day) => ({ ...dayOf(range(20, 40)), day }));
    const { firstActive } = summarize({ days, firsts: [], quick: [] }, "2026-12-03");
    expect(firstActive).toMatchObject({ weekday: firstActive?.weekend, weekdayDays: 2, weekendDays: 1 });
  });
});

import { describe, expect, it } from "vitest";

import { morningClock } from "./morning-time.ts";

const ready = (weekday: number, weekend = weekday) => ({ daysLeft: 0, firstActive: { weekday, weekend, weekdayDays: 5, weekendDays: 4 } });

describe("the morning brief's clock time", () => {
  it("is 8:00 while the rhythm is not ready", () => {
    expect(morningClock(null, "2026-12-03")).toEqual({ clock: "08:00", basis: "default" });
    expect(morningClock({ daysLeft: 2, firstActive: { weekday: 9 * 60, weekend: 9 * 60, weekdayDays: 3, weekendDays: 3 } }, "2026-12-03")).toEqual({ clock: "08:00", basis: "default" });
    expect(morningClock({ daysLeft: 0 }, "2026-12-03")).toEqual({ clock: "08:00", basis: "default" });
  });

  it("is the median first active minute minus 15 minutes, rounded down to 5 minutes", () => {
    expect(morningClock(ready(9 * 60), "2026-12-03")).toEqual({ clock: "08:45", basis: "rhythm" });
    expect(morningClock(ready(9 * 60 + 12), "2026-12-03")).toEqual({ clock: "08:55", basis: "rhythm" });
    expect(morningClock(ready(9 * 60 + 19), "2026-12-03")).toEqual({ clock: "09:00", basis: "rhythm" });
  });

  it("uses the weekend median on a Saturday and a Sunday, and the weekday median otherwise", () => {
    const view = ready(8 * 60, 10 * 60 + 30);
    expect(morningClock(view, "2026-12-03").clock).toBe("07:45");
    expect(morningClock(view, "2026-12-05").clock).toBe("10:15");
    expect(morningClock(view, "2026-12-06").clock).toBe("10:15");
  });

  it("stays between 5:00 and 11:00", () => {
    expect(morningClock(ready(5 * 60), "2026-12-03").clock).toBe("05:00");
    expect(morningClock(ready(14 * 60), "2026-12-03").clock).toBe("11:00");
  });
});

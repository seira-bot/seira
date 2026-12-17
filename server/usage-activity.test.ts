import { describe, expect, it } from "vitest";
import { rangeBefore, rowTokens, timeZoneOf, usageActivity } from "./usage-activity.ts";
import { summarizeUsage, usageSources, type UsageRow } from "./usage-ledger.ts";

const row = (over: Partial<UsageRow>): UsageRow => ({
  at: "2026-12-02T10:00:00.000Z", botId: "b1", botName: "Scout", threadId: "t1", instanceId: "claude", driverKind: "claudeAgent",
  model: "claude-sonnet-5", input: 1_000, output: 100, cachedInput: 400, costUsd: 0.1, trigger: { kind: "owner" }, ...over,
});
const range = (from: string, to: string) => ({ from: new Date(`${from}T00:00:00.000Z`), to: new Date(`${to}T23:59:59.999Z`) });

describe("usage sources", () => {
  it("counts a teammate's turn under whoever started the run above it, and a lone turn under its own trigger", () => {
    const routine = row({ threadId: "chief", turnId: "c1", trigger: { kind: "routine", routineId: "r1", label: "Digest" } });
    const helper = row({ threadId: "writer", turnId: "w1", trigger: { kind: "bot" }, parent: { threadId: "chief", turnId: "c1" } });
    const deeper = row({ threadId: "checker", turnId: "k1", trigger: { kind: "bot" }, parent: { threadId: "writer", turnId: "w1" } });
    const orphan = row({ threadId: "lost", turnId: "l1", trigger: { kind: "bot" }, parent: { threadId: "gone", turnId: "g1" } });
    const person = row({ threadId: "p", turnId: "p1", trigger: { kind: "user", email: "ada@example.com" } });
    const sources = usageSources([routine, helper, deeper, orphan, person]);
    expect([routine, helper, deeper, orphan, person].map((each) => sources.get(each))).toEqual(["routine", "routine", "routine", "bot", "person"]);
  });

  it("stops on a loop of parents", () => {
    const a = row({ threadId: "a", turnId: "1", trigger: { kind: "bot" }, parent: { threadId: "b", turnId: "1" } });
    const b = row({ threadId: "b", turnId: "1", trigger: { kind: "helper" }, parent: { threadId: "a", turnId: "1" } });
    const sources = usageSources([a, b]);
    expect(sources.get(a)).toMatch(/bot|helper/);
    expect(sources.get(b)).toMatch(/bot|helper/);
  });

  it("groups and splits by source", () => {
    const chief = row({ threadId: "chief", turnId: "c1", trigger: { kind: "routine", routineId: "r1" } });
    const writer = row({ threadId: "writer", turnId: "w1", trigger: { kind: "bot" }, parent: { threadId: "chief", turnId: "c1" }, model: "gpt-6" });
    const owner = row({ threadId: "o", turnId: "o1" });
    const bySource = summarizeUsage([chief, writer, owner], "source");
    expect(bySource.groups.map((group) => [group.key, group.turns])).toEqual(expect.arrayContaining([["source:routine", 2], ["source:owner", 1]]));
    const byDay = summarizeUsage([chief, writer, owner], "day", null, "source");
    expect(byDay.groups[0]!.segments!.map((piece) => [piece.key, piece.turns])).toEqual([["source:routine", 2], ["source:owner", 1]]);
  });
});

describe("usage activity", () => {
  it("fills every day of the range and books each row to its UTC day", () => {
    const activity = usageActivity([row({}), row({ at: "2026-12-03T23:30:00.000Z", costUsd: null })], [], range("2026-12-01", "2026-12-04"), "UTC");
    expect(activity.days.map((day) => [day.day, day.turns, day.tokens, day.costUsd])).toEqual([
      ["2026-12-01", 0, 0, null], ["2026-12-02", 1, 700, 0.1], ["2026-12-03", 1, 700, null], ["2026-12-04", 0, 0, null],
    ]);
  });

  it("finds the busiest weekday and hour in the asked time zone", () => {
    const rows = [
      row({ startedAt: "2026-12-01T20:30:00.000Z", input: 50_000 }),
      row({ startedAt: "2026-12-02T03:00:00.000Z" }),
    ];
    expect(usageActivity(rows, [], range("2026-12-01", "2026-12-02"), "UTC").busiest).toEqual({ weekday: 2, hour: 20 });
    expect(usageActivity(rows, [], range("2026-12-01", "2026-12-02"), "Asia/Jakarta").busiest).toEqual({ weekday: 3, hour: 3 });
    expect(usageActivity([], [], range("2026-12-01", "2026-12-02"), "UTC").busiest).toBeNull();
  });

  it("says which bot cost most, how much routines started, the cache rate against before, and a peak day", () => {
    const rows = [
      row({ botId: "a", botName: "Atlas", costUsd: 3, at: "2026-12-01T10:00:00.000Z", trigger: { kind: "routine", routineId: "r" } }),
      row({ botId: "b", botName: "Brook", costUsd: 1, at: "2026-12-02T10:00:00.000Z" }),
      row({ botId: "b", botName: "Brook", costUsd: 0, at: "2026-12-03T10:00:00.000Z" }),
      row({ botId: "b", botName: "Brook", costUsd: 0, at: "2026-12-04T10:00:00.000Z", input: 20_000, cachedInput: 0, output: 0 }),
    ];
    const before = [row({ input: 1_000, cachedInput: 100 })];
    const { insights } = usageActivity(rows, before, range("2026-12-01", "2026-12-04"), "UTC");
    expect(insights).toEqual([
      { kind: "topBot", botId: "a", botName: "Atlas", costUsd: 3, percent: 75 },
      { kind: "cacheRate", percent: 5, before: 10 },
      { kind: "peakDay", day: "2026-12-04", tokens: 20_000, times: 3.6 },
    ]);
    const routineHeavy = usageActivity([rows[0]!, rows[1]!], [], range("2026-12-01", "2026-12-02"), "UTC").insights;
    expect(routineHeavy).toContainEqual({ kind: "routineShare", percent: 50 });
    expect(usageActivity([row({ botId: "a" })], [], range("2026-12-01", "2026-12-02"), "UTC").insights.map((each) => each.kind)).toEqual(["cacheRate"]);
  });

  it("counts fresh input plus output, reads time zones safely, and finds the days before", () => {
    expect(rowTokens({ input: 1_000, cachedInput: 2_000, output: 5 })).toBe(5);
    expect(timeZoneOf("Asia/Jakarta")).toBe("Asia/Jakarta");
    expect(timeZoneOf("Mars/Base")).toBeNull();
    expect(timeZoneOf(null)).toBeNull();
    const before = rangeBefore(range("2026-12-01", "2026-12-17"));
    expect([before.from.toISOString(), before.to.toISOString()]).toEqual(["2026-11-14T00:00:00.000Z", "2026-11-30T23:59:59.999Z"]);
  });
});

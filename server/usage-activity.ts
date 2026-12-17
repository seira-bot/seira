import type { UsageActivity, UsageActivityDay, UsageInsight } from "../shared/usage-activity.ts";
import { usageSources, type UsageRow } from "./usage-ledger.ts";

const DAY_MS = 24 * 60 * 60_000;
const QUARTER_HOUR_MS = 15 * 60_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const TOP_BOT_MIN_BOTS = 2;
const ROUTINE_SHARE_MIN = 20;
const PEAK_MIN_DAYS = 3;
const PEAK_MIN_TIMES = 2;

const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
const price = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/** Fresh input plus output: the tokens a usage bar counts for one row. */
export function rowTokens(row: Pick<UsageRow, "input" | "cachedInput" | "output">): number {
  const input = count(row.input);
  return Math.max(0, input - Math.min(count(row.cachedInput), input)) + count(row.output);
}

/** A time zone the runtime knows, else null. */
export function timeZoneOf(value: string | null): string | null {
  if (!value || value.length > 64) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** The local weekday and hour of a time, cached per quarter hour because formatting is slow over a year of rows. */
function localClock(timeZone: string): (at: number) => { weekday: number; hour: number } {
  const format = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "numeric", hourCycle: "h23" });
  const seen = new Map<number, { weekday: number; hour: number }>();
  return (at) => {
    const slot = Math.floor(at / QUARTER_HOUR_MS);
    let clock = seen.get(slot);
    if (!clock) {
      const parts = format.formatToParts(new Date(slot * QUARTER_HOUR_MS));
      clock = {
        weekday: Math.max(0, WEEKDAYS.indexOf(parts.find((part) => part.type === "weekday")?.value ?? "")),
        hour: Number(parts.find((part) => part.type === "hour")?.value ?? 0) % 24,
      };
      seen.set(slot, clock);
    }
    return clock;
  };
}

function busiestOf(rows: readonly UsageRow[], timeZone: string): UsageActivity["busiest"] {
  const clock = localClock(timeZone);
  const byWeekday = Array.from({ length: 7 }, () => 0);
  const byHour = Array.from({ length: 24 }, () => 0);
  for (const row of rows) {
    const at = Date.parse(row.startedAt ?? row.at);
    if (!Number.isFinite(at)) continue;
    const tokens = rowTokens(row);
    const { weekday, hour } = clock(at);
    byWeekday[weekday] += tokens;
    byHour[hour] += tokens;
  }
  const top = (values: number[]) => values.reduce((best, value, index) => value > values[best]! ? index : best, 0);
  return byWeekday.some((value) => value > 0) ? { weekday: top(byWeekday), hour: top(byHour) } : null;
}

function cacheShare(rows: readonly UsageRow[]): number | null {
  let input = 0;
  let cached = 0;
  for (const row of rows) {
    input += count(row.input);
    cached += Math.min(count(row.cachedInput), count(row.input));
  }
  return input > 0 ? Math.round((cached / input) * 100) : null;
}

function insightsOf(rows: readonly UsageRow[], before: readonly UsageRow[], days: readonly UsageActivityDay[]): UsageInsight[] {
  const insights: UsageInsight[] = [];
  const bots = new Map<string, { name: string; cost: number }>();
  let cost = 0;
  for (const row of rows) {
    const usd = price(row.costUsd) ?? 0;
    cost += usd;
    const bot = bots.get(row.botId) ?? { name: row.botName || row.botId, cost: 0 };
    bot.cost += usd;
    bots.set(row.botId, bot);
  }
  const top = [...bots.entries()].sort((a, b) => b[1].cost - a[1].cost)[0];
  if (top && bots.size >= TOP_BOT_MIN_BOTS && cost > 0 && top[1].cost > 0) {
    insights.push({ kind: "topBot", botId: top[0], botName: top[1].name, costUsd: top[1].cost, percent: Math.round((top[1].cost / cost) * 100) });
  }
  const sources = usageSources(rows);
  let tokens = 0;
  let routine = 0;
  for (const row of rows) {
    const spent = rowTokens(row);
    tokens += spent;
    if (sources.get(row) === "routine") routine += spent;
  }
  const routinePercent = tokens > 0 ? Math.round((routine / tokens) * 100) : 0;
  if (routinePercent >= ROUTINE_SHARE_MIN) insights.push({ kind: "routineShare", percent: routinePercent });
  const cache = cacheShare(rows);
  if (cache !== null) insights.push({ kind: "cacheRate", percent: cache, before: cacheShare(before) });
  const active = days.filter((day) => day.tokens > 0);
  if (active.length >= PEAK_MIN_DAYS) {
    const peak = active.reduce((best, day) => day.tokens > best.tokens ? day : best);
    const average = active.reduce((sum, day) => sum + day.tokens, 0) / active.length;
    const times = Math.round((peak.tokens / average) * 10) / 10;
    if (times >= PEAK_MIN_TIMES) insights.push({ kind: "peakDay", day: peak.day, tokens: peak.tokens, times });
  }
  return insights;
}

/** A period's tokens and cost per UTC day, its busiest weekday and hour in `timeZone`, and its insights. `before` holds
 * the rows of the same number of days just before, for the comparisons. */
export function usageActivity(rows: readonly UsageRow[], before: readonly UsageRow[], range: { from: Date; to: Date }, timeZone: string): UsageActivity {
  const days = new Map<string, UsageActivityDay>();
  const first = Date.UTC(range.from.getUTCFullYear(), range.from.getUTCMonth(), range.from.getUTCDate());
  for (let at = first; at <= range.to.getTime(); at += DAY_MS) {
    const day = new Date(at).toISOString().slice(0, 10);
    days.set(day, { day, tokens: 0, costUsd: null, turns: 0 });
  }
  for (const row of rows) {
    const entry = days.get(row.at.slice(0, 10));
    if (!entry) continue;
    entry.tokens += rowTokens(row);
    entry.turns += 1;
    const usd = price(row.costUsd);
    if (usd !== null) entry.costUsd = (entry.costUsd ?? 0) + usd;
  }
  const list = [...days.values()];
  return {
    from: range.from.toISOString(),
    to: range.to.toISOString(),
    days: list,
    busiest: busiestOf(rows, timeZone),
    insights: insightsOf(rows, before, list),
  };
}

/** The same number of days right before a range. */
export function rangeBefore(range: { from: Date; to: Date }): { from: Date; to: Date } {
  const length = range.to.getTime() - range.from.getTime() + 1;
  return { from: new Date(range.from.getTime() - length), to: new Date(range.from.getTime() - 1) };
}

// What the owner's rhythm days say, as plain functions of the saved days. The day starts at 4:00 local time and is cut
// into 96 slots of 15 minutes; a mask is 24 hex characters, one bit per slot.
import type { RhythmTime, RhythmView } from "../../shared/briefing.ts";
import { validZone } from "./check-plan.ts";

export const SLOT_MINUTES = 15;
export const SLOTS = 96;
export const DAY_START_MINUTE = 240;
export const VALID_SLOTS = 4;
export const READY_DAYS = 5;
export const WINDOW_DAYS = 14;
export const MAX_DAYS = 60;
const MIN_SPLIT_DAYS = 3;
const TOP_HOURS = 3;
const MIN_QUICK_SAMPLES = 3;
const EMPTY_MASK = "0".repeat(24);

export interface RhythmDay {
  day: string;
  zone?: string;
  active: string;
  typing: string;
  meeting: string;
  /** Messages the owner sent in each local clock hour, 0 to 23. */
  sent: number[];
  /** The slot the day's morning brief was posted in, so the push does not count as the owner's arrival. */
  brief?: number;
}
export interface FirstAsk { day: string; botId: string; /** Minutes after 4:00 of that day. */ minute: number }
export interface QuickSample { day: string; hour: number; seconds: number }
export interface RhythmData { days: RhythmDay[]; firsts: FirstAsk[]; quick: QuickSample[] }

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string): Intl.DateTimeFormat {
  let one = formatters.get(zone);
  if (!one) {
    one = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    formatters.set(zone, one);
  }
  return one;
}

export const shiftDay = (day: string, by: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);
export const weekdayOf = (day: string): number => new Date(`${day}T00:00:00Z`).getUTCDay();
export const isWeekend = (day: string): boolean => [0, 6].includes(weekdayOf(day));

export interface ClockPoint {
  /** The rhythm day the moment belongs to: the local date, until 4:00. */
  day: string;
  /** Minutes after 4:00 of that day, 0 to 1439. */
  minute: number;
  /** The local clock hour, 0 to 23. */
  hour: number;
}

export function clockPoint(ms: number, timeZone: string | undefined): ClockPoint {
  const parts = formatter(validZone(timeZone) ?? "UTC").formatToParts(new Date(ms));
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((entry) => entry.type === type)?.value ?? 0);
  const hour = part("hour"), clock = hour * 60 + part("minute");
  const date = `${String(part("year")).padStart(4, "0")}-${String(part("month")).padStart(2, "0")}-${String(part("day")).padStart(2, "0")}`;
  return { day: clock < DAY_START_MINUTE ? shiftDay(date, -1) : date, minute: (clock - DAY_START_MINUTE + 1440) % 1440, hour };
}

/** The local clock hour a slot starts in. */
export const slotHour = (slot: number): number => Math.floor(((slot * SLOT_MINUTES + DAY_START_MINUTE) % 1440) / 60);

export const emptyDay = (day: string, zone?: string): RhythmDay => ({ day, ...(zone ? { zone } : {}), active: EMPTY_MASK, typing: EMPTY_MASK, meeting: EMPTY_MASK, sent: Array.from({ length: 24 }, () => 0) });

export function withSlot(mask: string, slot: number): string {
  return (BigInt(`0x${mask}`) | (1n << BigInt(slot))).toString(16).padStart(24, "0");
}
export function slotsOf(mask: string): number[] {
  const value = BigInt(`0x${mask}`);
  const out: number[] = [];
  for (let slot = 0; slot < SLOTS; slot += 1) if ((value >> BigInt(slot)) & 1n) out.push(slot);
  return out;
}

export const isValidDay = (day: RhythmDay): boolean => slotsOf(day.active).length >= VALID_SLOTS;

const middle = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b), at = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[at]! : Math.round((sorted[at - 1]! + sorted[at]!) / 2);
};
const toClock = (afterFour: number): number => (afterFour + DAY_START_MINUTE) % 1440;

const BRIEF_SLOTS = 2;
/** The first active slot of a day, in minutes after 4:00. The slots right after the morning brief are skipped while any other slot exists. */
function firstOf(day: RhythmDay): number {
  const slots = slotsOf(day.active), brief = day.brief;
  const others = brief === undefined ? slots : slots.filter((slot) => slot < brief || slot >= brief + BRIEF_SLOTS);
  return (others[0] ?? slots[0]!) * SLOT_MINUTES;
}
/** The end of the last active slot before the longest quiet stretch; the quiet after the last slot counts as one. */
function lastOf(day: RhythmDay): number {
  const active = slotsOf(day.active);
  let best = active.length - 1, bestGap = SLOTS - active.at(-1)! - 1 + active[0]!;
  for (let index = 0; index < active.length - 1; index += 1) {
    const gap = active[index + 1]! - active[index]! - 1;
    if (gap > bestGap) {
      best = index;
      bestGap = gap;
    }
  }
  return (active[best]! + 1) * SLOT_MINUTES;
}

function timeOf(days: RhythmDay[], pick: (day: RhythmDay) => number): RhythmTime | undefined {
  if (!days.length) return undefined;
  const weekdays = days.filter((day) => !isWeekend(day.day)), weekends = days.filter((day) => isWeekend(day.day));
  if (weekdays.length >= MIN_SPLIT_DAYS && weekends.length >= MIN_SPLIT_DAYS) {
    return { weekday: toClock(middle(weekdays.map(pick))), weekend: toClock(middle(weekends.map(pick))), weekdayDays: weekdays.length, weekendDays: weekends.length };
  }
  const all = toClock(middle(days.map(pick)));
  return { weekday: all, weekend: all, weekdayDays: weekdays.length, weekendDays: weekends.length };
}

const ascending = (hours: Iterable<number>): number[] => [...hours].sort((a, b) => a - b);

export interface Summary extends Omit<RhythmView, "morning" | "timeZone"> {
  /** True once the rhythm times the brief and tells bots. */
  ready: boolean;
}

/** `today` is the rhythm day of the moment the summary is for. */
export function summarize(data: RhythmData, today: string): Summary {
  const valid = data.days.filter(isValidDay).sort((a, b) => a.day.localeCompare(b.day));
  const since = shiftDay(today, -(WINDOW_DAYS - 1));
  const daysCounted = valid.filter((day) => day.day >= since && day.day <= today).length;
  const used = valid.slice(-WINDOW_DAYS);
  const sentByHour = Array.from({ length: 24 }, () => 0);
  const meetingDays = Array.from({ length: 24 }, () => 0);
  for (const day of used) {
    day.sent.forEach((count, hour) => { sentByHour[hour]! += count; });
    for (const hour of new Set(slotsOf(day.meeting).map(slotHour))) meetingDays[hour]! += 1;
  }
  const busyHours = sentByHour.map((count, hour) => ({ count, hour })).filter((one) => one.count > 0)
    .sort((a, b) => b.count - a.count || a.hour - b.hour).slice(0, TOP_HOURS).map((one) => one.hour);
  const meetingNeed = Math.max(2, Math.ceil(used.length * 0.3));
  const meetingHours = meetingDays.flatMap((count, hour) => (count >= meetingNeed ? [hour] : []));
  const quickByHour = new Map<number, number[]>();
  for (const sample of data.quick) quickByHour.set(sample.hour, [...(quickByHour.get(sample.hour) ?? []), sample.seconds]);
  const quickHours = [...quickByHour].filter(([, seconds]) => seconds.length >= MIN_QUICK_SAMPLES)
    .map(([hour, seconds]) => ({ hour, median: middle(seconds) })).sort((a, b) => a.median - b.median || a.hour - b.hour).slice(0, TOP_HOURS).map((one) => one.hour);
  const hoursOf = new Map(used.map((day) => [day.day, new Set(slotsOf(day.active).map(slotHour))]));
  const heatmap = Array.from({ length: 7 }, (_, weekday) => {
    const days = used.filter((day) => weekdayOf(day.day) === weekday);
    return Array.from({ length: 24 }, (_, hour) => (days.length ? Math.round((days.filter((day) => hoursOf.get(day.day)!.has(hour)).length / days.length) * 100) / 100 : 0));
  });
  const now = data.days.find((day) => day.day === today);
  const slots = Array.from({ length: SLOTS }, (_, slot) => {
    if (!now) return "-";
    const bit = 1n << BigInt(slot);
    if (BigInt(`0x${now.typing}`) & bit) return "t";
    if (BigInt(`0x${now.active}`) & bit) return "a";
    return BigInt(`0x${now.meeting}`) & bit ? "m" : "-";
  }).join("");
  const firstActive = timeOf(used, firstOf), lastActive = timeOf(used, lastOf);
  return {
    ready: daysCounted >= READY_DAYS, daysCounted, daysLeft: Math.max(0, READY_DAYS - daysCounted),
    ...(firstActive ? { firstActive } : {}), ...(lastActive ? { lastActive } : {}),
    ...(quickHours.length ? { quickHours: ascending(quickHours) } : {}), ...(busyHours.length ? { busyHours: ascending(busyHours) } : {}),
    ...(meetingHours.length ? { meetingHours } : {}), heatmap, today: slots,
  };
}

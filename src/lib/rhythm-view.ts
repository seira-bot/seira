import { clockOptions } from "@/lib/clock-time";
import { intlLocale, t } from "@/lib/i18n";
import type { RhythmTime, RhythmView } from "../../shared/briefing";

export const HEAT_LEVELS = 5;
export const STRIP_SLOTS = 96;
const SLOTS_PER_HOUR = 4;
const STRIP_START_HOUR = 4;

/** A local minute after midnight as a clock time in the app's language. */
export function minuteLabel(minute: number, locale = intlLocale(), wholeHour = false): string {
  const at = new Date(Date.UTC(2000, 0, 1, 0, Math.round(minute)));
  return new Intl.DateTimeFormat(locale, { ...clockOptions(locale, wholeHour), timeZone: "UTC" }).format(at);
}

export function hourLabel(hour: number, locale = intlLocale()): string {
  return minuteLabel(((hour % 24) + 24) % 24 * 60, locale, true);
}

/** Hours in a row become one span: [9, 10, 11, 15] reads "9 AM to 12 PM, 3 PM to 4 PM". */
export function hourRanges(hours: readonly number[], locale = intlLocale()): string {
  const sorted = [...new Set(hours.filter((hour) => Number.isInteger(hour) && hour >= 0 && hour < 24))].sort((a, b) => a - b);
  const spans: Array<[number, number]> = [];
  for (const hour of sorted) {
    const last = spans[spans.length - 1];
    if (last && last[1] === hour - 1) last[1] = hour;
    else spans.push([hour, hour]);
  }
  return spans.map(([from, to]) => t("rhythm.page.range", { from: hourLabel(from, locale), to: hourLabel(to + 1, locale) })).join(", ");
}

const sameTime = (time: RhythmTime): boolean => time.weekday !== undefined && time.weekday === time.weekend;

/** "7:10 AM weekdays, 8:40 AM weekends", or "7:10 AM" alone when both are the same; null when the rhythm has no time yet. */
export function timeOfDayValue(time: RhythmTime | undefined, locale = intlLocale()): string | null {
  if (!time) return null;
  if (sameTime(time)) return minuteLabel(time.weekday!, locale);
  const parts = [
    ...(time.weekday !== undefined ? [t("rhythm.page.weekdays", { time: minuteLabel(time.weekday, locale) })] : []),
    ...(time.weekend !== undefined ? [t("rhythm.page.weekends", { time: minuteLabel(time.weekend, locale) })] : []),
  ];
  return parts.length ? parts.join(", ") : null;
}

export function hoursValue(hours: readonly number[] | undefined, locale = intlLocale()): string | null {
  if (!hours?.length) return null;
  return hourRanges(hours, locale) || null;
}

export function learningLine(daysLeft: number): string {
  return t(daysLeft === 1 ? "rhythm.page.learningOne" : "rhythm.page.learningMany", { count: daysLeft });
}

function zoned(at: number, timeZone: string | undefined, locale: string): string {
  const options = { ...clockOptions(locale), ...(timeZone ? { timeZone } : {}) };
  try {
    return new Intl.DateTimeFormat(locale, options).format(new Date(at));
  } catch {
    return new Intl.DateTimeFormat(locale, clockOptions(locale)).format(new Date(at));
  }
}

/** The brief's time and why it is that time. */
export function briefValue(view: Pick<RhythmView, "morning" | "timeZone">, locale = intlLocale()): string | null {
  const morning = view.morning;
  if (!morning || !Number.isFinite(morning.at)) return null;
  const time = zoned(morning.at, view.timeZone, locale);
  return t(morning.basis === "rhythm" ? "rhythm.page.briefRhythm" : "rhythm.page.briefDefault", { time });
}

/** The words behind a row: how many days it counts. */
export function whyDays(view: Pick<RhythmView, "daysCounted">): string {
  return t("rhythm.page.whyDays", { count: view.daysCounted });
}

export function whyTimeOfDay(time: RhythmTime | undefined, view: Pick<RhythmView, "daysCounted">): string {
  if (!time) return whyDays(view);
  if (sameTime(time)) return t("rhythm.page.whyDays", { count: time.weekdayDays + time.weekendDays });
  return t("rhythm.page.whySplit", { weekdays: time.weekdayDays, weekend: time.weekendDays });
}

/** 0 for a day with no use, then 1 to 4 as the share of days grows. */
export function heatLevel(share: number): number {
  if (!(share > 0)) return 0;
  return Math.min(HEAT_LEVELS - 1, Math.ceil(Math.min(1, share) * (HEAT_LEVELS - 1)));
}

/** Sunday first, as the heat map's rows are. */
export function weekdayNames(locale = intlLocale()): string[] {
  const format = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  return Array.from({ length: 7 }, (_, index) => format.format(new Date(Date.UTC(2024, 0, 7 + index))));
}

/** One line a screen reader gets for a row of the heat map. */
export function dayLabel(name: string, row: readonly number[] | undefined, locale = intlLocale()): string {
  const cells = row ?? [];
  const peak = cells.reduce((best, share, hour) => (share > (cells[best] ?? 0) ? hour : best), 0);
  if (!(cells[peak]! > 0)) return t("rhythm.page.dayNone", { day: name });
  return t("rhythm.page.dayPeak", { day: name, time: hourLabel(peak, locale) });
}

export type StripKind = "active" | "typing" | "meeting" | "none";

export function stripCells(today: string): StripKind[] {
  return Array.from({ length: STRIP_SLOTS }, (_, index) => {
    const mark = today[index];
    return mark === "a" ? "active" : mark === "t" ? "typing" : mark === "m" ? "meeting" : "none";
  });
}

/** Where an hour label sits along the strip, as a share of its width; the strip starts at 4:00. */
export function stripShare(hour: number): number {
  return (((hour - STRIP_START_HOUR + 24) % 24) * SLOTS_PER_HOUR) / STRIP_SLOTS;
}

export const stripHasUse = (today: string): boolean => /[atm]/.test(today);

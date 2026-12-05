// A habit the owner keeps with one bot, offered as a routine: the first message of the day to that bot falls in the same
// 60-minute window on at least 4 of the last 7 weekdays, and no enabled routine of that bot runs then.
import type { Routine } from "../routines.ts";
import { nextOccurrence } from "../routine-schedules.ts";
import { clockPoint, isWeekend, shiftDay, type FirstAsk } from "./owner-rhythm-stats.ts";

export const HABIT_WEEKDAYS = 7;
export const HABIT_MIN_DAYS = 4;
export const HABIT_WINDOW_MINUTES = 60;
const LOOK_AHEAD_MS = 7 * 86_400_000;
const MAX_OCCURRENCES = 400;

export const habitKey = (botId: string): string => `habit:${botId}`;

export interface Habit {
  botId: string;
  /** The window in minutes after 4:00 of the rhythm day. */
  start: number;
  end: number;
  /** How many of the last 7 weekdays fell in it. */
  days: number;
}

/** The most recent weekdays before `today`, newest first. */
export function lastWeekdays(today: string, count = HABIT_WEEKDAYS): string[] {
  const out: string[] = [];
  for (let back = 1; out.length < count && back <= 28; back += 1) {
    const day = shiftDay(today, -back);
    if (!isWeekend(day)) out.push(day);
  }
  return out;
}

/** The window of `minutes` that holds the most of them, and how many it holds; the earliest on a tie. */
export function busiestWindow(minutes: readonly number[]): { start: number; days: number } | null {
  let best: { start: number; days: number } | null = null;
  for (const start of [...minutes].sort((a, b) => a - b)) {
    const days = minutes.filter((minute) => minute >= start && minute < start + HABIT_WINDOW_MINUTES).length;
    if (!best || days > best.days) best = { start, days };
  }
  return best;
}

/** True when a recurring routine of the bot runs on a weekday inside the window within the next week. */
export function runsInWindow(routines: readonly Routine[], botId: string, window: { start: number; end: number }, now: number, timeZone: string | undefined): boolean {
  return routines.some((routine) => {
    if (routine.botId !== botId || !routine.enabled || routine.checks?.length) return false;
    const schedule = routine.schedule;
    if (schedule.type === "once" || schedule.type === "limit_reset") return false;
    let at = now;
    for (let seen = 0; seen < MAX_OCCURRENCES; seen += 1) {
      const next = nextOccurrence(schedule, at);
      if (next === null || next - now > LOOK_AHEAD_MS) return false;
      const here = clockPoint(next, timeZone);
      if (!isWeekend(here.day) && here.minute >= window.start && here.minute < window.end) return true;
      at = next;
    }
    return true;
  });
}

/** The habits worth offering, the strongest first. Bots the owner turned the suggestion down for are left out. */
export function habits(input: {
  firsts: readonly FirstAsk[];
  today: string;
  now: number;
  timeZone: string | undefined;
  declined(key: string): boolean;
  known(botId: string): boolean;
  routines: readonly Routine[];
}): Habit[] {
  const days = new Set(lastWeekdays(input.today));
  const byBot = new Map<string, number[]>();
  for (const first of input.firsts) if (days.has(first.day)) byBot.set(first.botId, [...(byBot.get(first.botId) ?? []), first.minute]);
  return [...byBot].flatMap(([botId, minutes]): Habit[] => {
    if (input.declined(habitKey(botId)) || !input.known(botId)) return [];
    const window = busiestWindow(minutes);
    if (!window || window.days < HABIT_MIN_DAYS) return [];
    const habit = { botId, start: window.start, end: window.start + HABIT_WINDOW_MINUTES, days: window.days };
    return runsInWindow(input.routines, botId, habit, input.now, input.timeZone) ? [] : [habit];
  }).sort((a, b) => b.days - a.days || a.start - b.start || a.botId.localeCompare(b.botId));
}

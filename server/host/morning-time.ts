// The clock time of the morning brief: 15 minutes before the owner usually arrives once the rhythm is ready, else 8:00.
import type { RhythmView } from "../../shared/briefing.ts";
import { isWeekend } from "./owner-rhythm-stats.ts";

export const DEFAULT_MORNING = "08:00";
const EARLY_MINUTES = 15;
const FLOOR_MINUTES = 5 * 60;
const CEILING_MINUTES = 11 * 60;

const clock = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** `day` is the local date the brief is for, "YYYY-MM-DD": its kind (weekday or weekend) picks which median is used. */
export function morningClock(view: Pick<RhythmView, "daysLeft" | "firstActive"> | null, day: string): { clock: string; basis: "rhythm" | "default" } {
  const first = view?.firstActive;
  const median = first ? (isWeekend(day) ? first.weekend ?? first.weekday : first.weekday ?? first.weekend) : undefined;
  if (!view || view.daysLeft > 0 || median === undefined) return { clock: DEFAULT_MORNING, basis: "default" };
  const early = Math.floor((median - EARLY_MINUTES) / 5) * 5;
  return { clock: clock(Math.min(CEILING_MINUTES, Math.max(FLOOR_MINUTES, early))), basis: "rhythm" };
}

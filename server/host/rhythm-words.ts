// The owner's rhythm in words for a bot: one line in the system prompt, and the answer of the person_rhythm tool. Only a
// model reads these, so they stay English.
import type { RhythmView } from "../../shared/briefing.ts";

export const RHYTHM_LINE_MAX = 300;
export const RHYTHM_OFF = "The person turned rhythm learning off. Do not guess their times.";
const MAX_LISTED = 4;
const TAIL = "Seira learned this from how they use it, so it can be wrong.";

type Words = Pick<RhythmView, "daysLeft" | "firstActive" | "lastActive" | "quickHours" | "busyHours" | "meetingHours">;

const clock = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
const hours = (list: readonly number[]): string => {
  const shown = list.slice(0, MAX_LISTED).map((hour) => clock(hour * 60));
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0]!;
};

function usually(view: Words): string | undefined {
  const first = view.firstActive, last = view.lastActive;
  if (!first || !last || first.weekday === undefined || first.weekend === undefined || last.weekday === undefined || last.weekend === undefined) return undefined;
  if (first.weekday === first.weekend && last.weekday === last.weekend) return `usually starts around ${clock(first.weekday)} and is last active around ${clock(last.weekday)}`;
  return `usually starts around ${clock(first.weekday)} on weekdays and ${clock(first.weekend)} on weekends, and is last active around ${clock(last.weekday)} and ${clock(last.weekend)}`;
}

/** At most 300 characters, or "" while the rhythm is still being learned. */
export function rhythmLine(view: Words): string {
  const start = usually(view);
  if (view.daysLeft > 0 || !start) return "";
  const optional = [
    view.quickHours?.length ? `Replies fastest around ${hours(view.quickHours)}.` : "",
    view.meetingHours?.length ? `Usually has meetings around ${hours(view.meetingHours)}.` : "",
  ].filter(Boolean);
  const build = () => [`The person ${start}.`, ...optional, `${TAIL} Times are local.`].join(" ");
  while (build().length > RHYTHM_LINE_MAX && optional.length) optional.pop();
  return build();
}

/** What the person_rhythm tool answers. */
export function rhythmAnswer(view: Words & { daysCounted: number }): string {
  const line = rhythmLine(view);
  if (!line) {
    return `Still learning the person's rhythm: ${view.daysLeft} more ${view.daysLeft === 1 ? "day" : "days"} of use needed. ${view.daysCounted} of 5 counted so far. Do not guess their hours.`;
  }
  return [line, view.busyHours?.length ? `Sends the most messages around ${hours(view.busyHours)}.` : ""].filter(Boolean).join(" ");
}

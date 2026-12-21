// When routines next need this machine: the desktop's keep-awake (`wakeHold`) and a Cloud home's sleep check
// (server/cloud-power.ts); and when they next run, for the Board's Coming up. Pure over RoutineManager's routines and runs.
import type { Routine, RoutineRun } from "./routines.ts";
import { runLimitAt } from "./routine-bounds.ts";
import { nextCronRuns } from "../shared/routine-schedule.ts";

type Due = Pick<Routine, "enabled" | "nextRunAt" | "checks" | "wakeAt" | "checkedAt"> & Partial<Pick<Routine, "id">>;
type Run = Pick<RoutineRun, "status" | "retryAt"> & Partial<Pick<RoutineRun, "routineId">>;
const startsLater = (run: Run, now: number) => run.status === "queued" && (run.retryAt ?? 0) > now;
/** Every time a run is due: enabled routines' next runs and queued runs' retries. A routine with checks counts only the
 * next time they have something to do on time (`checksDue`). */
const dueTimes = (routines: readonly Due[], runs: readonly Run[], now: number, checksDue: (routine: Due) => number | undefined) =>
  [...routines.filter((routine) => routine.enabled).map((routine) => routine.checks ? checksDue(routine) : routine.nextRunAt),
    ...runs.filter((run) => startsLater(run, now)).map((run) => run.retryAt)].filter((at): at is number => typeof at === "number");

/** The longest a sleeping Cloud home leaves its routines' checks unread. */
export const CHECK_WAKE_MS = 60 * 60_000;
/** On the desktop, plain checks run whenever the computer is awake and never keep it awake. */
const meetingsDue = (routine: Due) => routine.wakeAt;
/** A Cloud home also wakes an hour after the last check, never before the routine's next check. A check that ran without
 * a checked time (trouble, or a run it queued) counts from now, so it can never hold the home awake. */
const cloudChecksDue = (now: number) => (routine: Due) => {
  if (routine.nextRunAt == null || !routine.checks?.length) return routine.wakeAt;
  const hourly = (routine.checkedAt ?? now) + CHECK_WAKE_MS;
  const retried = hourly <= now && routine.nextRunAt > now;
  return Math.min(routine.wakeAt ?? Infinity, Math.max(retried ? now + CHECK_WAKE_MS : hourly, routine.nextRunAt));
};

/** Every time a run is due, with the routine it is for. */
const dueWith = (routines: readonly Due[], runs: readonly Run[], now: number): { at: number; routineId?: string }[] => {
  const found: { at: number; routineId?: string }[] = [];
  for (const routine of routines) {
    const at = routine.enabled ? (routine.checks ? meetingsDue(routine) : routine.nextRunAt) : undefined;
    if (typeof at === "number") found.push({ at, routineId: routine.id });
  }
  for (const run of runs) if (startsLater(run, now) && typeof run.retryAt === "number") found.push({ at: run.retryAt, routineId: run.routineId });
  return found;
};

export type WakeHold = { hold: boolean; reason?: "running" | "due"; at?: number; routineId?: string };

/** Hold the desktop awake: a run that started, or one due within the horizon. A run that waits on a person holds only
 * when `waitingHolds` is true (the default): their answer wakes the computer. */
export function wakeHoldOf(routines: readonly Due[], runs: readonly Run[], now: number, horizonMs: number, { waitingHolds = true }: { waitingHolds?: boolean } = {}): WakeHold {
  const holding = ["queued", "running", ...(waitingHolds ? ["waiting"] : [])];
  const active = runs.find((run) => holding.includes(run.status) && !startsLater(run, now));
  if (active) return { hold: true, reason: "running", ...(active.routineId ? { routineId: active.routineId } : {}) };
  const due = dueWith(routines, runs, now).filter((entry) => entry.at <= now + horizonMs).sort((a, b) => a.at - b.at)[0];
  return due === undefined ? { hold: false } : { hold: true, reason: "due", at: due.at, ...(due.routineId ? { routineId: due.routineId } : {}) };
}

/** A Cloud home's sleep check: a run queued to start now, or running, keeps it awake. One waiting for a person does
 * not: their answer wakes the home. */
export const activeRunsOf = (runs: readonly Run[], now: number) => runs.some((run) => run.status === "running" || (run.status === "queued" && !startsLater(run, now)));

/** The earliest time a run is due; null when none. */
export function nextDueOf(routines: readonly Due[], runs: readonly Run[], now: number): number | null {
  const due = dueTimes(routines, runs, now, cloudChecksDue(now));
  return due.length ? Math.min(...due) : null;
}

type Started = Run & Pick<RoutineRun, "startedAt" | "timeoutMinutes" | "waitedMs" | "workedMs" | "asked" | "target">;
/** When this process's scheduler next has work: a routine's next run, or its checks once `checksFrom` has passed; a queued
 * run (now, or its retry); a started run reaching its limit (routine-bounds.ts). `skip` leaves out routines whose target is gone. */
export function schedulerDueOf<R extends Due>(routines: readonly R[], runs: readonly Started[], now: number, checksFrom: number, skip: (routine: R) => boolean = () => false): number | null {
  let at = Infinity;
  for (const routine of routines) {
    if (!routine.enabled || skip(routine)) continue;
    const next = Math.min(routine.nextRunAt ?? Infinity, routine.checks ? routine.wakeAt ?? Infinity : Infinity);
    if (next !== Infinity) at = Math.min(at, routine.checks ? Math.max(next, checksFrom) : next);
  }
  for (const run of runs) {
    if (run.status === "queued") at = Math.min(at, run.retryAt ?? now);
    else at = Math.min(at, runLimitAt(run, now) ?? Infinity);
  }
  return at === Infinity ? null : at;
}

type Upcoming = Pick<Routine, "id" | "enabled" | "schedule" | "nextRunAt" | "createdAt"> & Partial<Pick<Routine, "workflowId">>;
/** A run within this of a planned time is that time's run (the calendar's rule). */
const RUN_TOLERANCE_MS = 60_000;
const MAX_CRON_PER_RANGE = 400;
const dayStart = (at: number) => new Date(at).setHours(0, 0, 0, 0);
const nextDay = (at: number) => { const date = new Date(at); date.setDate(date.getDate() + 1); return date.getTime(); };
const atTime = (day: number, time: string) => { const [hour, minute] = time.split(":").map(Number); return new Date(day).setHours(hour!, minute, 0, 0); };

function plannedTimes(routine: Upcoming, now: number, to: number): number[] {
  const { schedule } = routine;
  const inRange = (at: number) => at > now && at < to && at >= routine.createdAt;
  if (schedule.type === "once") return inRange(schedule.at) ? [schedule.at] : [];
  if (schedule.type === "daily") {
    const times: number[] = [];
    for (let day = dayStart(now); day < to; day = nextDay(day)) if (schedule.weekdays.includes(new Date(day).getDay())) times.push(atTime(day, schedule.time));
    return times.filter(inRange);
  }
  if (schedule.type === "cron") return nextCronRuns(schedule, Math.max(now, routine.createdAt, routine.nextRunAt ?? 0) - 1, MAX_CRON_PER_RANGE).filter(inRange);
  return routine.nextRunAt != null && inRange(routine.nextRunAt) ? [routine.nextRunAt] : [];
}

/** The planned runs of enabled routines after `now` and within the horizon, soonest first: the same times the
 * automations calendar shows as scheduled (`occurrencesIn` in src/lib/automation-calendar.ts). A time that already has
 * a run is left out. */
export function upcomingRunsOf<R extends Upcoming>(routines: readonly R[], runs: readonly Pick<RoutineRun, "routineId" | "scheduledFor">[], now: number, horizonMs: number): { at: number; routine: R }[] {
  const found: { at: number; routine: R; key: string }[] = [];
  for (const routine of routines) {
    if (!routine.enabled) continue;
    const own = runs.filter((run) => run.routineId === routine.id);
    for (const at of plannedTimes(routine, now, now + horizonMs)) {
      if (!own.some((run) => Math.abs(run.scheduledFor - at) < RUN_TOLERANCE_MS)) found.push({ at, routine, key: `${routine.workflowId || routine.id}|${routine.id}|${at}` });
    }
  }
  return found.sort((left, right) => left.at - right.at || left.key.localeCompare(right.key)).map(({ at, routine }) => ({ at, routine }));
}

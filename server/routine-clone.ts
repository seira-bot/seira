import { cloneAttachments } from "./routine-attachments.ts";
import { cloneSchedule } from "./routine-schedules.ts";
import type { Routine, RoutineRun } from "./routines.ts";

export function cloneRoutine(routine: Routine): Routine {
  return {
    ...routine,
    schedule: cloneSchedule(routine.schedule),
    attachments: cloneAttachments(routine.attachments),
  };
}

export function snapshotRun(run: RoutineRun): RoutineRun {
  return {
    ...run,
    ...(run.workflowRetry ? { workflowRetry: { ...run.workflowRetry } } : {}),
    attachments: cloneAttachments(run.attachments),
    denials: run.denials ? [...run.denials] : undefined,
    ...(run.stepThreads ? { stepThreads: structuredClone(run.stepThreads) } : {}),
  };
}

export function cloneRun(run: RoutineRun): RoutineRun {
  const copy = snapshotRun(run);
  // Only the host owns dispatch evidence and pending Workshop projections.
  if (copy.command) delete copy.command;
  return copy;
}

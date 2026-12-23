import { ROUTINE_HANDOFF_WAIT } from "../shared/routines.ts";
import type { RoutineRun } from "./routines.ts";
import { isWorkflowRest } from "./workflows/rest-text.ts";

/** Whether a routine run waits on the person, and not on a teammate, a busy bot or a set time. */
export const runWaitsOnPerson = (run: Pick<RoutineRun, "status" | "attention">): boolean =>
  run.status === "waiting" && run.attention !== ROUTINE_HANDOFF_WAIT && !isWorkflowRest(run.attention);

import { commandProblem } from "./routine-command.ts";
import { continuityCarry, executionTurn } from "./routine-execution.ts";
import { startPrompt, type RoutineFailureFacts } from "./routine-recovery.ts";
import type { Routine, RoutineManagerOptions, RoutineRun } from "./routines.ts";
import type { WorkflowCopyLookup } from "./workflows/routine-link.ts";

export interface WorkflowRoutineOptions {
  /** Runs a workflow run's steps. The runner ends the run through `RoutineManager.workflowRunState`. */
  startWorkflow?: (run: RoutineRun, threadId: string, onDispatchError: (message: string) => void) => Promise<void>;
  /** The step copy and bots of a workflow, for a routine that runs it. */
  workflowCopy?: WorkflowCopyLookup;
}

export interface RoutineDispatchDeps {
  options: Pick<RoutineManagerOptions, "startGoal" | "startTurn" | "promptSaid" | "startWorkflow" | "reportReader">;
  routines: readonly Pick<Routine, "id" | "prompt" | "continuity">[];
  runs: readonly RoutineRun[];
  failThread: (threadId: string, message: string, facts?: RoutineFailureFacts) => void;
}

export async function startRoutineWork(deps: RoutineDispatchDeps, run: RoutineRun, threadId: string): Promise<void> {
  const { options, failThread } = deps;
  const prompt = run.prompt ?? deps.routines.find((r) => r.id === run.routineId)?.prompt;
  if (!prompt) {
    failThread(threadId, "The routine was deleted before it could start", { cause: "refused" });
    return;
  }
  const triggerSource = run.triggerSource ?? (run.manual ? "manual" : "schedule");
  if (run.workflowId !== undefined) {
    if (!options.startWorkflow) return failThread(threadId, "Workflows are unavailable");
    return options.startWorkflow(run, threadId, (message) => failThread(threadId, message, { cause: "refused" }));
  }
  if (run.target === "room-goal") {
    if (!options.startGoal) {
      failThread(threadId, "Room goal routines are unavailable");
      return;
    }
    await options.startGoal(
      run.groupId,
      threadId,
      prompt,
      run.botId,
      run.id,
      (message) => failThread(threadId, message, { cause: "refused" }),
    );
  } else {
    const blocked = commandProblem(run);
    if (blocked) return failThread(threadId, blocked, { cause: "refused" });
    const runOn = run.runOn ?? "seira";
    const turn = executionTurn({ id: run.routineId, name: run.routineName, trigger: triggerSource, runOn },
      prompt, run.command?.source, run.attachments, continuityCarry(run, deps.routines, deps.runs, options.reportReader?.(run.botId, threadId)));
    const text = startPrompt(run, turn.automationCommand?.instruction ?? "", turn.prompt, (first) => options.promptSaid?.(threadId, first) === true);
    await options.startTurn(
      run.botId, threadId, text, runOn, triggerSource,
      (message) => failThread(threadId, message, { cause: "refused" }), run.id, turn.automationCommand,
    );
  }
}

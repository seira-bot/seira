import { ROUTINE_GOAL_RUN_LIMIT_MINUTES, type RoutineAccess } from "./routines.ts";
import type { ModelSelection } from "./wire.ts";

export const WORKFLOW_LIMITS = {
  steps: 50, connections: 100, name: 80, instruction: 20_000, question: 2_000, note: 2_000, waitMinutes: 43_200,
} as const;
/** A workflow run stops after this much work; its waits do not count. */
export const WORKFLOW_RUN_LIMIT_MINUTES = ROUTINE_GOAL_RUN_LIMIT_MINUTES;
export const WORKFLOW_STEP_OUTPUT_CHARS = 20_000;
/** A `workflow.run` frame carries at most this much of each step's output; the full output is read from the run. */
export const WORKFLOW_FRAME_OUTPUT_CHARS = 300;

/** A bot step's `botId` in a built-in run review workflow: the bot that did the run that started it. It names no bot,
 * so only a run that a finished run started can run that step. */
export const WORKFLOW_RUN_BOT = "@run";
/** A workflow that Seira keeps for a setting: `run-review` writes the cause of a run that needs a look in Spending. */
export type WorkflowBuiltIn = "run-review";

export interface WorkflowPosition { x: number; y: number }
export interface WorkflowStepBase { id: string; position: WorkflowPosition }
export const WORKFLOW_OPERATORS = ["eq", "ne", "gt", "gte", "lt", "lte", "contains", "exists", "missing"] as const;
export interface WorkflowRule extends WorkflowStepBase {
  kind: "rule";
  field: string;
  operator: typeof WORKFLOW_OPERATORS[number];
  value?: string | number | boolean;
}
export type WorkflowStep =
  /** The bot owns the results chat. Reading the event does not start a turn. */
  | (WorkflowStepBase & { kind: "input"; botId: string })
  | WorkflowRule
  /** `modelSelection` and `access` override the routine's own for this step only. */
  | (WorkflowStepBase & { kind: "bot"; botId: string; instruction: string; modelSelection?: ModelSelection; access?: RoutineAccess })
  | (WorkflowStepBase & { kind: "check"; question: string })
  | (WorkflowStepBase & { kind: "wait"; minutes: number })
  /** `spending`: the cause shown with the run in Spending; only a built-in run review workflow posts there. */
  | (WorkflowStepBase & { kind: "post"; text?: string; destination?: "board" | "spending"; each?: string })
  | (WorkflowStepBase & { kind: "note"; text: string });
export type WorkflowStepKind = WorkflowStep["kind"];
export type WorkflowBranch = "yes" | "no";
/** A check or rule selects a branch. */
export interface WorkflowConnection { id: string; from: string; to: string; branch?: WorkflowBranch }
export interface WorkflowGraph { steps: WorkflowStep[]; connections: WorkflowConnection[] }
/** `manual`: it runs only when a person starts it, so it has no start on purpose. */
export interface Workflow extends WorkflowGraph { id: string; name: string; manual?: boolean; builtIn?: WorkflowBuiltIn; createdAt: number; updatedAt: number }
/** `ifUpdatedAt`: refuse the change when the saved workflow is newer (another window changed it). */
export interface WorkflowInput extends WorkflowGraph { name: string; manual?: boolean; ifUpdatedAt?: number; proposalCreatedAt?: number }
/** The body of `PATCH /api/workflows/:id/words`. `updatedAt`: of the workflow that the person read. `text`: the new
 * instruction of a bot step, question of a check step, or text of a post step. */
export interface WorkflowWordsInput { updatedAt: number; steps: { id: string; text: string }[] }
export interface WorkflowProposal {
  workflowId: string;
  baseUpdatedAt: number;
  draft: WorkflowInput;
  samples: string[];
  createdAt: number;
}
/** A workflow drawn from a finished reply, not saved yet. `omitted`: steps left out because the person may not use
 * their bot. `trimmed`: steps past the step limit. */
export interface DrawnWorkflow { draft: WorkflowInput; omitted: number; trimmed: number }

export type WorkflowProblemCode =
  | "workflow_shape" | "workflow_name" | "workflow_too_big" | "workflow_duplicate_id" | "workflow_unknown_step"
  | "workflow_loop" | "workflow_note_connected" | "workflow_branch_not_check" | "workflow_branch_missing"
  | "workflow_duplicate_branch" | "workflow_too_many_outgoing" | "workflow_bot_missing"
  | "workflow_instruction_missing" | "workflow_question_missing" | "workflow_wait_range" | "workflow_text_too_long"
  | "workflow_no_start" | "workflow_many_starts" | "workflow_start_not_bot" | "workflow_changed"
  | "workflow_rule" | "workflow_input" | "workflow_destination" | "workflow_reads_only";
export interface WorkflowProblem { code: WorkflowProblemCode; stepId?: string; connectionId?: string; message: string }

export type WorkflowStepStatus = "waiting" | "running" | "done" | "failed" | "skipped" | "not_run";
export type WorkflowStepErrorCode =
  | "delivery_failed" | "bot_missing" | "bot_busy_too_long" | "turn_failed" | "needs_person" | "check_unclear" | "restart_cut" | "run_stopped" | "run_limit";
export interface WorkflowStepRun {
  stepId: string;
  status: WorkflowStepStatus;
  botId?: string;
  threadId?: string;
  /** Redacted, at most WORKFLOW_STEP_OUTPUT_CHARS. A check and a wait pass on the output they received. */
  output?: string;
  outputClipped?: true;
  answer?: WorkflowBranch;
  postedMessageId?: string;
  itemReceipts?: Record<string, string>;
  error?: string;
  errorCode?: WorkflowStepErrorCode;
  waitingFor?: "time" | "bot" | "person";
  resumeAt?: number;
  /** The step whose output this step received. */
  fromStepId?: string;
  /** Copied from an earlier run by "Run again from here". */
  carried?: true;
  attempts?: number;
  busySince?: number;
  startedAt?: number;
  finishedAt?: number;
}
/** `run`: a finished run that needs a look in Spending. */
export type WorkflowRunStartKind = "schedule" | "manual" | "webhook" | "app" | "run";
/** The start that fired a run: `id` is the routine, webhook or app trigger, or the run review's start. */
export interface WorkflowRunStart { kind: WorkflowRunStartKind; id: string }
export type WorkflowRunStatus = "active" | "completed" | "failed" | "stopped";
export interface WorkflowRun {
  /** The id of the routine run it belongs to. */
  runId: string;
  workflowId: string;
  routineId: string;
  workflowName: string;
  status: WorkflowRunStatus;
  /** The graph as it was when the run started. */
  graph: WorkflowGraph;
  botIds: string[];
  startStepId: string;
  currentStepId?: string;
  fromRunId?: string;
  /** The original webhook room. Null means a direct chat. Older runs can omit this field. */
  workflowRoomId?: string | null;
  /** The start that fired the run. Absent on a run made before starts were kept. */
  start?: WorkflowRunStart;
  /** The text of the event that fired the run. The first step receives it as its input. */
  event?: string;
  /** What the start step receives on "Run again from here", and the chat it was said in. */
  input?: { fromStepId: string; output: string; threadId?: string };
  /** One chat per bot per run: bot id to thread id. */
  threads: Record<string, string>;
  stepRuns: WorkflowStepRun[];
  createdAt: number;
  updatedAt: number;
}
export type WorkflowRunUpdate = Omit<WorkflowRun, "graph">;
export type WorkflowFrame =
  | { kind: "workflow"; workflow: Workflow }
  | { kind: "workflow.deleted"; workflowId: string }
  | { kind: "workflow.run"; run: WorkflowRunUpdate };

import {
  WORKFLOW_LIMITS,
  type WorkflowBranch,
  type WorkflowGraph,
  type WorkflowProblemCode,
  type WorkflowStep,
  type WorkflowStepKind,
} from "../../shared/workflows";
import { findLoop, stepById, stepOrder } from "../../shared/workflow-graph";
import type { ClientProblem } from "../../shared/workflow-validation";
import { isBranchStep } from "../../shared/workflow-validation";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { ApiError } from "@/state/api";


export { botIdsOf, findLoop, outgoing, startSteps, stepById, stepOrder } from "../../shared/workflow-graph";
export { runnableProblem, saveProblems, type ClientProblem, type WorkflowDraftLike } from "../../shared/workflow-validation";
export type ConnectRefusal = "self" | "note" | "loop" | "input";
export type WaitUnit = "minutes" | "hours" | "days";

const TITLE_CHARS = 60;

export const KIND_LABEL: Record<WorkflowStepKind, LocaleKey> = {
  input: "workflow.kind.input",
  rule: "workflow.kind.rule",
  bot: "workflow.kind.bot",
  check: "workflow.kind.check",
  wait: "workflow.kind.wait",
  post: "workflow.kind.post",
  note: "workflow.kind.note",
};

export const PROBLEM_TEXT: Record<WorkflowProblemCode, LocaleKey> = {
  workflow_input: "workflow.problem.input",
  workflow_rule: "workflow.problem.rule",
  workflow_shape: "workflow.problem.shape",
  workflow_duplicate_id: "workflow.problem.shape",
  workflow_unknown_step: "workflow.problem.shape",
  workflow_name: "workflow.problem.name",
  workflow_too_big: "workflow.problem.tooBig",
  workflow_loop: "workflow.problem.loop",
  workflow_note_connected: "workflow.problem.noteConnected",
  workflow_branch_not_check: "workflow.problem.branchNotCheckOrRule",
  workflow_branch_missing: "workflow.problem.branchMissingOrRule",
  workflow_duplicate_branch: "workflow.problem.duplicateBranchOrRule",
  workflow_too_many_outgoing: "workflow.problem.tooManyOutgoing",
  workflow_bot_missing: "workflow.problem.botMissing",
  workflow_instruction_missing: "workflow.problem.instructionMissing",
  workflow_question_missing: "workflow.problem.questionMissing",
  workflow_wait_range: "workflow.problem.waitRange",
  workflow_text_too_long: "workflow.problem.textTooLong",
  workflow_no_start: "workflow.problem.noStartOrRule",
  workflow_many_starts: "workflow.problem.manyStarts",
  workflow_start_not_bot: "workflow.problem.startNotBotOrRule",
  workflow_changed: "workflow.problem.changed",
  workflow_destination: "workflow.problem.destination",
  workflow_reads_only: "workflow.problem.readsOnly",
};

/** The order a keyboard visits the steps: the flow first, then the rest from top to bottom and left to right. */
export function readingOrder(graph: WorkflowGraph): WorkflowStep[] {
  const flow = stepOrder(graph);
  const inFlow = new Set(flow.map((step) => step.id));
  const loose = graph.steps.filter((step) => !inFlow.has(step.id)).sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
  return [...flow, ...loose];
}

/** `branch` names the slot of a check; the connection now in that slot would be replaced, so it does not count. */
export function connectRefusal(graph: WorkflowGraph, from: string, to: string, branch?: WorkflowBranch): ConnectRefusal | null {
  if (from === to) return "self";
  const source = stepById(graph, from);
  const target = stepById(graph, to);
  if (!source || !target) return null;
  if (target.kind === "input") return "input";
  if (source.kind === "note" || target.kind === "note") return "note";
  const kept = graph.connections.filter((connection) => {
    if (connection.from !== from) return true;
    if (isBranchStep(source)) return branch === undefined || connection.branch !== branch;
    return false;
  });
  return findLoop({ steps: graph.steps, connections: [...kept, { id: "new-connection", from, to, ...(branch ? { branch } : {}) }] }) ? "loop" : null;
}

export function waitParts(minutes: number): { amount: number; unit: WaitUnit } {
  if (minutes > 0 && minutes % 1440 === 0) return { amount: minutes / 1440, unit: "days" };
  if (minutes > 0 && minutes % 60 === 0) return { amount: minutes / 60, unit: "hours" };
  return { amount: minutes, unit: "minutes" };
}

export function waitMinutes(amount: number, unit: WaitUnit): number {
  return amount * (unit === "days" ? 1440 : unit === "hours" ? 60 : 1);
}

export function waitText(minutes: number): string {
  const { amount, unit } = waitParts(minutes);
  return t(`workflow.wait.${unit}.${amount === 1 ? "one" : "other"}` as const, { count: amount });
}

export function stepsText(count: number): string {
  return t(count === 1 ? "workflow.steps.one" : "workflow.steps.other", { count });
}

const firstLine = (text: string): string => text.split("\n").find((line) => line.trim())?.trim() ?? "";

export function stepTitle(step: WorkflowStep, botName: (botId: string) => string | undefined): string {
  switch (step.kind) {
    case "input": return botName(step.botId) ?? t(KIND_LABEL.input);
    case "rule": return step.field ? [step.field, t(`workflow.rule.${step.operator}` as const), step.value].join(" ").trim() : t(KIND_LABEL.rule);
    case "bot": return botName(step.botId) ?? t("workflow.step.noBot");
    case "check": {
      const question = step.question.trim();
      if (!question) return t("workflow.step.noQuestion");
      return question.length > TITLE_CHARS ? `${question.slice(0, TITLE_CHARS)}…` : question;
    }
    case "wait": return t("workflow.step.waitTitle", { duration: waitText(step.minutes) });
    case "post": return step.destination === "board" ? t("workflow.rule.boardTask") : step.destination === "spending" ? t("workflow.rule.spending")
      : firstLine(step.text ?? "").slice(0, TITLE_CHARS) || t("workflow.step.postTitle");
    case "note": return firstLine(step.text) || t("workflow.step.emptyNote");
  }
}

export function problemText(problem: ClientProblem, graph: WorkflowGraph & { name?: string }, botName: (botId: string) => string | undefined): string {
  const step = problem.stepId ? stepById(graph, problem.stepId) : undefined;
  const label = step ? (step.kind === "bot" ? stepTitle(step, botName) : t(KIND_LABEL[step.kind])) : t(KIND_LABEL.bot);
  const key = problem.code === "workflow_name" && graph.name !== undefined && !graph.name.trim() ? "workflow.problem.nameEmpty" : PROBLEM_TEXT[problem.code];
  return t(key, {
    step: label,
    max: WORKFLOW_LIMITS.name,
    steps: WORKFLOW_LIMITS.steps,
    connections: WORKFLOW_LIMITS.connections,
  });
}

const isProblemCode = (value: unknown): value is WorkflowProblemCode => typeof value === "string" && Object.hasOwn(PROBLEM_TEXT, value);

export function serverProblems(error: unknown): ClientProblem[] {
  if (!(error instanceof ApiError) || !error.body) return [];
  const { problems, code, stepId, connectionId } = error.body;
  const pick = (value: unknown): ClientProblem | null => {
    if (typeof value !== "object" || value === null) return null;
    const item = value as Record<string, unknown>;
    if (!isProblemCode(item.code)) return null;
    return {
      code: item.code,
      ...(typeof item.stepId === "string" ? { stepId: item.stepId } : {}),
      ...(typeof item.connectionId === "string" ? { connectionId: item.connectionId } : {}),
    };
  };
  if (Array.isArray(problems)) {
    const list = problems.map(pick).filter((problem): problem is ClientProblem => problem !== null);
    if (list.length) return list;
  }
  const single = pick({ code, stepId, connectionId });
  return single ? [single] : [];
}

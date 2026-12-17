import { WORKFLOW_LIMITS, WORKFLOW_RUN_BOT, type Workflow, type WorkflowConnection, type WorkflowGraph, type WorkflowProblemCode, type WorkflowStep } from "./workflows.ts";
import { findLoop, startSteps, stepById, stepOrder } from "./workflow-graph.ts";
import { validField, validRule } from "./workflow-rules.ts";

export interface ClientProblem { code: WorkflowProblemCode; stepId?: string; connectionId?: string }
export type WorkflowDraftLike = WorkflowGraph & { name: string; builtIn?: Workflow["builtIn"] };
export const isBranchStep = (step: WorkflowStep) => step.kind === "check" || step.kind === "rule";

export function saveProblems(input: WorkflowDraftLike, botExists: (botId: string) => boolean): ClientProblem[] {
  const problems: ClientProblem[] = [];
  const add = (code: WorkflowProblemCode, where: { stepId?: string; connectionId?: string } = {}) => { problems.push({ code, ...where }); };
  const name = input.name.trim();

  if (!name || name.length > WORKFLOW_LIMITS.name) add("workflow_name");
  if (input.steps.length > WORKFLOW_LIMITS.steps || input.connections.length > WORKFLOW_LIMITS.connections) {
    add("workflow_too_big");
    return problems;
  }

  const seenSteps = new Set<string>();
  for (const step of input.steps) {
    if (seenSteps.has(step.id)) add("workflow_duplicate_id", { stepId: step.id });
    seenSteps.add(step.id);
  }
  const seenConnections = new Set<string>();
  for (const connection of input.connections) {
    if (seenConnections.has(connection.id)) add("workflow_duplicate_id", { connectionId: connection.id });
    seenConnections.add(connection.id);
  }

  const runReview = input.builtIn === "run-review";
  for (const step of input.steps) {
    if (step.kind !== "bot" && step.kind !== "input") continue;
    if (step.botId === WORKFLOW_RUN_BOT ? !runReview : !botExists(step.botId)) add("workflow_bot_missing", { stepId: step.id });
  }
  for (const step of input.steps) {
    if (step.kind === "bot" && !step.instruction.trim()) add("workflow_instruction_missing", { stepId: step.id });
  }
  for (const step of input.steps) {
    if (step.kind === "input" && input.connections.some((edge) => edge.to === step.id)) add("workflow_input", { stepId: step.id });
    if (step.kind === "post" && step.each !== undefined && !validField(step.each)) add("workflow_rule", { stepId: step.id });
    if (step.kind === "post" && (step.destination === "spending" ? !runReview || step.each !== undefined : runReview)) add("workflow_destination", { stepId: step.id });
    if (step.kind === "rule" && !validRule(step)) add("workflow_rule", { stepId: step.id });
    if (step.kind === "check" && !step.question.trim()) add("workflow_question_missing", { stepId: step.id });
  }
  for (const step of input.steps) {
    if (step.kind === "wait" && !(Number.isInteger(step.minutes) && step.minutes >= 1 && step.minutes <= WORKFLOW_LIMITS.waitMinutes)) {
      add("workflow_wait_range", { stepId: step.id });
    }
  }
  for (const step of input.steps) {
    const tooLong = step.kind === "bot" ? step.instruction.length > WORKFLOW_LIMITS.instruction
      : step.kind === "check" ? step.question.length > WORKFLOW_LIMITS.question
      : step.kind === "post" ? (step.text?.length ?? 0) > WORKFLOW_LIMITS.instruction
      : step.kind === "note" ? step.text.length > WORKFLOW_LIMITS.note
      : false;
    if (tooLong) add("workflow_text_too_long", { stepId: step.id });
  }

  const known: WorkflowConnection[] = [];
  for (const connection of input.connections) {
    if (stepById(input, connection.from) && stepById(input, connection.to)) known.push(connection);
    else add("workflow_unknown_step", { connectionId: connection.id });
  }
  const joined: WorkflowConnection[] = [];
  for (const connection of known) {
    const ends = [stepById(input, connection.from)!, stepById(input, connection.to)!];
    const note = ends.find((end) => end.kind === "note");
    if (note) add("workflow_note_connected", { stepId: note.id, connectionId: connection.id });
    else joined.push(connection);
  }
  for (const connection of joined) {
    const from = stepById(input, connection.from)!;
    if (!isBranchStep(from) && connection.branch) add("workflow_branch_not_check", { stepId: from.id, connectionId: connection.id });
  }
  for (const connection of joined) {
    const from = stepById(input, connection.from)!;
    if (isBranchStep(from) && !connection.branch) add("workflow_branch_missing", { stepId: from.id, connectionId: connection.id });
  }
  const branches = new Set<string>();
  for (const connection of joined) {
    const from = stepById(input, connection.from)!;
    if (!isBranchStep(from) || !connection.branch) continue;
    const key = `${from.id}:${connection.branch}`;
    if (branches.has(key)) add("workflow_duplicate_branch", { stepId: from.id, connectionId: connection.id });
    branches.add(key);
  }
  for (const step of input.steps) {
    if (isBranchStep(step) || step.kind === "note") continue;
    if (joined.filter((connection) => connection.from === step.id).length > 1) add("workflow_too_many_outgoing", { stepId: step.id });
  }
  const loop = findLoop({ steps: input.steps, connections: joined });
  if (loop) add("workflow_loop", { stepId: loop.from, connectionId: loop.id });
  return problems;
}

export function runnableProblem(graph: WorkflowGraph, botExists: (botId: string) => boolean): ClientProblem | null {
  const starts = startSteps(graph);
  if (starts.length === 0) return { code: "workflow_no_start" };
  if (starts.length > 1) return { code: "workflow_many_starts", stepId: starts[1]!.id };
  const start = starts[0]!;
  if (start.kind !== "bot" && start.kind !== "input") return { code: "workflow_start_not_bot", stepId: start.id };
  for (const step of stepOrder(graph)) {
    if ((step.kind === "bot" || step.kind === "input") && step.botId !== WORKFLOW_RUN_BOT && !botExists(step.botId)) return { code: "workflow_bot_missing", stepId: step.id };
  }
  return null;
}

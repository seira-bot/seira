import { z } from "zod";

import type { ServerErrorBody } from "../../shared/server-text.ts";
import {
  WORKFLOW_LIMITS,
  WORKFLOW_OPERATORS,
  type Workflow,
  type WorkflowGraph,
  type WorkflowInput,
  type WorkflowProblem,
} from "../../shared/workflows.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import { loadModelSelection } from "../routine-load.ts";
import { runnableProblem as checkStart, saveProblems, type ClientProblem } from "../../shared/workflow-validation.ts";
import { stepById, stepLabel } from "./graph.ts";

export interface WorkflowFacts {
  botName(botId: string): string | undefined;
  /** The workflow being saved is one Seira keeps for a setting. */
  builtIn?: Workflow["builtIn"];
  /** Whether the AI of a step, its own model or else its bot's, can leave its own skills out of a turn; undefined when not known. */
  hidesOwnSkills?(botId: string, own?: ModelSelection): boolean | undefined;
}
export type WorkflowCheck = { ok: true; value: WorkflowInput } | { ok: false; problems: WorkflowProblem[] };

const MAX_PROBLEMS = 20;
export const SHAPE_MESSAGE = "This workflow could not be saved. Reload it and try again.";

const id = z.string().regex(/^[\w-]{1,64}$/);
const text = z.string().default("");
const base = { id, position: z.object({ x: z.number(), y: z.number() }) };
const stepSchema = z.discriminatedUnion("kind", [
  z.looseObject({ ...base, kind: z.literal("bot"), botId: text, instruction: text }),
  z.object({ ...base, kind: z.literal("input"), botId: text }),
  z.object({ ...base, kind: z.literal("rule"), field: text, operator: z.enum(WORKFLOW_OPERATORS), value: z.union([z.string(), z.number(), z.boolean()]).optional() }),
  z.looseObject({ ...base, kind: z.literal("check"), question: text }),
  z.looseObject({ ...base, kind: z.literal("wait"), minutes: z.number() }),
  z.looseObject({ ...base, kind: z.literal("post"), text: z.string().optional(), destination: z.enum(["board", "spending"]).optional(), each: z.string().optional() }),
  z.looseObject({ ...base, kind: z.literal("note"), text }),
]);
const connectionSchema = z.looseObject({ id, from: id, to: id, branch: z.enum(["yes", "no"]).optional() });
const inputSchema = z.object({
  name: z.string(),
  steps: z.array(stepSchema),
  connections: z.array(connectionSchema),
  manual: z.boolean().optional(),
  ifUpdatedAt: z.number().optional(),
  proposalCreatedAt: z.number().int().nonnegative().optional(),
});

export function validateWorkflowInput(body: unknown, facts: WorkflowFacts): WorkflowCheck {
  const parsed = inputSchema.safeParse(body);
  if (!parsed.success) return { ok: false, problems: [{ code: "workflow_shape", message: SHAPE_MESSAGE }] };
  const value: WorkflowInput = { ...parsed.data, name: parsed.data.name.trim() };
  const problems = saveProblems({ ...value, ...(facts.builtIn ? { builtIn: facts.builtIn } : {}) }, (id) => Boolean(facts.botName(id)))
    .map((problem) => describe(problem, value, facts));
  const addShapeError = (stepId: string) => problems.push({ code: "workflow_shape", message: SHAPE_MESSAGE, stepId });
  for (const step of value.steps) {
    if (step.kind !== "bot") continue;
    const own = step as { modelSelection?: unknown; access?: unknown };
    if (own.modelSelection === null || own.modelSelection === undefined) delete own.modelSelection;
    else {
      const chosen = loadModelSelection(own.modelSelection);
      if (chosen) own.modelSelection = chosen;
      else addShapeError(step.id);
    }
    if (own.access === null || own.access === undefined) delete own.access;
    else if (own.access !== "read-and-draft") addShapeError(step.id);
    // A bot this person can't see is only said to be missing.
    else if ((own.modelSelection || facts.botName(step.botId)) && facts.hidesOwnSkills?.(step.botId, loadModelSelection(own.modelSelection)) === false) {
      problems.push(describe({ code: "workflow_reads_only", stepId: step.id }, value, facts));
    }
  }
  return problems.length ? { ok: false, problems } : { ok: true, value };
}

function describe(problem: ClientProblem, graph: WorkflowGraph & { name?: string }, facts: WorkflowFacts): WorkflowProblem {
  const step = problem.stepId ? stepById(graph, problem.stepId) : undefined;
  const label = step ? stepLabel(step, facts.botName) : "Step";
  const branch = graph.connections.find((edge) => edge.id === problem.connectionId)?.branch;
  const message = () => {
    switch (problem.code) {
      case "workflow_name": return graph.name ? `Use a workflow name of ${WORKFLOW_LIMITS.name} characters or fewer.` : "Give the workflow a name.";
      case "workflow_too_big": return `A workflow can have ${WORKFLOW_LIMITS.steps} steps and ${WORKFLOW_LIMITS.connections} connections at most.`;
      case "workflow_bot_missing": return `${label}: choose a bot for this step.`;
      case "workflow_instruction_missing": return `${label}: tell the bot what to do in this step.`;
      case "workflow_question_missing": return "AI check: write the yes-or-no question.";
      case "workflow_rule": return "Choose a field and a value that match the rule.";
      case "workflow_input": return "Use the input only at the start.";
      case "workflow_wait_range": return "Wait: choose 1 minute to 30 days.";
      case "workflow_text_too_long": return `${label}: this text is too long.`;
      case "workflow_note_connected": return "Note: a note can't connect to steps.";
      case "workflow_branch_not_check": return "Only rules and AI checks have Yes and No connections.";
      case "workflow_branch_missing": return `${label}: mark this connection Yes or No.`;
      case "workflow_duplicate_branch": return `${label}: it already has a ${branch === "yes" ? "Yes" : "No"} connection.`;
      case "workflow_too_many_outgoing": return `${label}: a step connects to one next step only.`;
      case "workflow_loop": return `${label}: this connection makes a loop. Remove it.`;
      case "workflow_no_start": return "Add an input or a bot step to start this workflow.";
      case "workflow_many_starts": return "A workflow starts at one step. Connect the other first steps after it.";
      case "workflow_start_not_bot": return "A workflow starts with an input or a bot step.";
      case "workflow_destination": return "Post results: only the run review workflow posts to Spending, and it posts nowhere else.";
      case "workflow_reads_only": return `${label}: this step only reads and drafts, and its AI can't leave its own skills out. Choose Claude Code, Codex, pi or an API model for it.`;
      default: return SHAPE_MESSAGE;
    }
  };
  return { ...problem, message: message() };
}

export function runnableProblem(graph: WorkflowGraph, facts: WorkflowFacts): WorkflowProblem | null {
  const problem = checkStart(graph, (id) => Boolean(facts.botName(id)));
  return problem ? describe(problem, graph, facts) : null;
}

export function problemBody(problems: WorkflowProblem[]): ServerErrorBody & { stepId?: string; connectionId?: string; problems: WorkflowProblem[] } {
  const first = problems[0];
  return {
    error: first?.message ?? SHAPE_MESSAGE,
    code: first?.code ?? "workflow_shape",
    ...(first?.stepId ? { stepId: first.stepId } : {}),
    ...(first?.connectionId ? { connectionId: first.connectionId } : {}),
    problems: problems.slice(0, MAX_PROBLEMS),
  };
}

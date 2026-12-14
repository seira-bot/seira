import { z } from "zod";

import { WORKFLOW_LIMITS, WORKFLOW_OPERATORS, type WorkflowGraph, type WorkflowInput, type WorkflowStep } from "../../shared/workflows.ts";
import { MAX_EXAMPLES } from "../../shared/workflow-examples.ts";
import { sameWorkflowOutcome, simulateWorkflow, WORKFLOW_BATCH_LIMIT } from "../../shared/workflow-rules.ts";
import { redactSecretsInText } from "../redact.ts";
import { runnableProblem, validateWorkflowInput, type WorkflowFacts } from "./validate.ts";
import { inlineSubflow, placeNewSteps } from "./subflow.ts";

const id = z.string().regex(/^[\w-]{1,64}$/);
const step = z.discriminatedUnion("kind", [
  z.strictObject({ id, kind: z.literal("input"), bot_id: z.string().optional() }),
  z.strictObject({ id, kind: z.literal("bot"), bot_id: z.string().optional(), instruction: z.string() }),
  z.strictObject({ id, kind: z.literal("rule"), field: z.string(), operator: z.enum(WORKFLOW_OPERATORS), value: z.union([z.string(), z.number(), z.boolean()]).optional() }),
  z.strictObject({ id, kind: z.literal("check"), question: z.string() }),
  z.strictObject({ id, kind: z.literal("post"), text: z.string().optional(), destination: z.enum(["board", "chat"]).optional(), each: z.string().optional() }),
  z.strictObject({ id, kind: z.literal("subflow"), workflow_id: id }),
  z.strictObject({ id, kind: z.literal("wait"), minutes: z.number() }),
  z.strictObject({ id, kind: z.literal("note"), text: z.string() }),
]);
const link = z.strictObject({ id: id.optional(), from: id, to: id, branch: z.enum(["yes", "no"]).optional() });

export const graphRequest = z.object({
  action: z.enum(["read", "propose", "simulate", "diagnose"]),
  workflow_id: id.optional(),
  run_id: id.optional(),
  if_updated_at: z.number().int().nonnegative().optional(),
  proposal_created_at: z.number().int().nonnegative().optional(),
  name: z.string().optional(),
  steps: z.array(step).max(WORKFLOW_LIMITS.steps).optional(),
  remove_step_ids: z.array(id).max(WORKFLOW_LIMITS.steps).optional(),
  connections: z.array(link).max(WORKFLOW_LIMITS.connections).optional(),
  samples: z.array(z.string().max(4000)).min(1).max(MAX_EXAMPLES).optional(),
});

type Request = z.infer<typeof graphRequest>;

export function ownGraph(graph: WorkflowGraph, botId: string): boolean {
  const owners = graph.steps.filter((item) => item.kind === "input" || item.kind === "bot");
  return owners.length > 0 && owners.every((item) => item.botId === botId);
}

const shown = (text: string) => redactSecretsInText(text).slice(0, 2000);

function visibleStep(item: WorkflowStep) {
  const base = { id: item.id, kind: item.kind };
  switch (item.kind) {
    case "bot": return { ...base, instruction: shown(item.instruction) };
    case "input": return base;
    case "check": return { ...base, question: shown(item.question) };
    case "wait": return { ...base, minutes: item.minutes };
    case "rule": return { ...base, field: shown(item.field), operator: item.operator, value: typeof item.value === "string" ? shown(item.value) : item.value };
    case "post": return { ...base, text: item.text && shown(item.text), destination: item.destination, each: item.each };
    case "note": return { ...base, text: shown(item.text) };
  }
}

export function describeGraph(graph: WorkflowInput) {
  return {
    name: shown(graph.name),
    steps: graph.steps.map(visibleStep),
    connections: graph.connections.map(({ id, from, to, branch }) => ({ id, from, to, branch })),
  };
}

export function agentGraph(args: Request, botId: string, base: WorkflowInput | null, facts: WorkflowFacts, lookup: (id: string) => WorkflowInput | null) {
  const steps = new Map(base?.steps.map((item) => [item.id, item]));
  const removed = new Set(args.remove_step_ids);
  for (const key of removed) if (!steps.delete(key)) return { error: "Select an existing step to remove." };
  const seen = new Set<string>();
  for (const item of args.steps ?? []) {
    if (seen.has(item.id) || removed.has(item.id)) return { error: "Change each step ID only once." };
    seen.add(item.id);
    const old = steps.get(item.id);
    if (item.kind === "subflow") {
      if (old) return { error: "Give the subflow a new step ID." };
      continue;
    }
    const position = old?.position ?? { x: 0, y: steps.size * 160 };
    if (item.kind === "bot" || item.kind === "input") {
      if (item.bot_id !== undefined && item.bot_id !== botId) return { error: "Propose steps for this bot only." };
      const { bot_id: _owner, ...fields } = item;
      const retained = old?.kind === item.kind ? old : {};
      steps.set(item.id, { ...retained, ...fields, botId, position });
    } else if (item.kind === "post") {
      const saved = old?.kind === "post" ? old : undefined;
      const destination = item.destination ?? saved?.destination;
      steps.set(item.id, {
        id: item.id, kind: item.kind, position, text: item.text ?? saved?.text,
        destination: destination === "board" ? "board" : undefined, each: (item.each ?? saved?.each) || undefined,
      });
    } else {
      steps.set(item.id, { ...item, position });
    }
  }
  const kept = (base?.connections ?? []).filter((edge) => !removed.has(edge.from) && !removed.has(edge.to));
  const connections = args.connections?.map((edge, index) => {
    const existing = kept.find((old) => old.from === edge.from && old.to === edge.to && old.branch === edge.branch);
    return { ...edge, id: edge.id ?? existing?.id ?? "edge-" + (index + 1) };
  }) ?? kept;
  const graph: WorkflowGraph = { steps: [...steps.values()], connections };
  for (const item of args.steps ?? []) {
    if (item.kind !== "subflow") continue;
    if (item.workflow_id === args.workflow_id) return { error: "Choose a different workflow as the subflow." };
    const source = lookup(item.workflow_id);
    if (!source || !ownGraph(source, botId)) return { error: "No such subflow." };
    const valid = validateWorkflowInput(source, facts);
    if (!valid.ok || runnableProblem(valid.value, facts)) return { error: "The subflow is not ready to run." };
    const error = inlineSubflow(graph, item.id, valid.value);
    if (error) return { error };
  }
  const checked = validateWorkflowInput({ name: args.name ?? base?.name ?? "Preview", ...graph, manual: base?.manual }, facts);
  if (!checked.ok) return { error: checked.problems[0]!.message };
  const problem = runnableProblem(checked.value, facts);
  if (problem) return { error: problem.message };
  placeNewSteps(checked.value, base);
  return { draft: checked.value };
}

const PREVIEW_CHARS = 32_000;
const ACTION_CHARS = 250;

export function compareGraph(current: WorkflowInput | null, draft: WorkflowInput, samples: string[]) {
  let remaining = PREVIEW_CHARS;
  const result = (trace: ReturnType<typeof simulateWorkflow>) => {
    const actionCount = trace.actions.length;
    const actions = trace.actions.slice(0, WORKFLOW_BATCH_LIMIT).map((text) => shown(text).slice(0, ACTION_CHARS));
    const truncated = actionCount > actions.length || trace.actions.some((text) => text.length > ACTION_CHARS);
    const preview = {
      ...trace, actions, destinations: trace.destinations.slice(0, actions.length),
      ...(truncated ? { truncated, actionCount } : {}),
    };
    const size = JSON.stringify(preview).length;
    if (size > remaining) return { truncated: true, actionCount, modelSteps: trace.modelSteps, blockedAt: trace.blockedAt };
    remaining -= size;
    return preview;
  };
  return samples.map((sample, index) => {
    const before = current?.steps.length ? simulateWorkflow(current, sample) : null;
    const after = simulateWorkflow(draft, sample);
    return {
      sample: index + 1,
      before: before && result(before),
      after: result(after),
      changed: before && before.blockedAt === undefined && after.blockedAt === undefined ? !sameWorkflowOutcome(before, after) : null,
    };
  });
}

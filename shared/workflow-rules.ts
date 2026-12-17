import { TODO_TITLE_CHARS } from "./todo.ts";
import { workflowInputText } from "./workflow-input.ts";
import { redactSecretsInText } from "./redact.ts";
import { outgoing, startSteps, stepById } from "./workflow-graph.ts";
import { WORKFLOW_LIMITS, WORKFLOW_STEP_OUTPUT_CHARS, type WorkflowBranch, type WorkflowGraph, type WorkflowRule, type WorkflowStep } from "./workflows.ts";

const FIELD = /^(?:\$|[\w-]+(?:\.[\w-]+)*)$/u;
const ORDERED = new Set(["gt", "gte", "lt", "lte"]);

export const validField = (field: string) => field.length <= 200 && FIELD.test(field);

export function validRule(rule: WorkflowRule): boolean {
  if (!validField(rule.field)) return false;
  if (rule.operator === "exists" || rule.operator === "missing") return true;
  if (ORDERED.has(rule.operator)) return typeof rule.value === "number" && Number.isFinite(rule.value);
  if (typeof rule.value === "string") return rule.value.length <= WORKFLOW_LIMITS.question && (rule.operator !== "contains" || rule.value.length > 0);
  return rule.operator !== "contains" && (typeof rule.value === "boolean" || Number.isFinite(rule.value));
}

function readInput(input: string): unknown {
  try { return JSON.parse(input); } catch { return input; }
}

export function workflowField(data: unknown, field: string): unknown {
  if (field === "$") return data;
  let item = data;
  for (const key of field.split(".")) {
    if (item === null || typeof item !== "object" || !Object.hasOwn(item, key)) return undefined;
    item = (item as Record<string, unknown>)[key];
  }
  return item;
}

function matches(rule: WorkflowRule, actual: unknown): boolean {
  const missing = actual == null || (typeof actual === "string" && !actual.trim());
  if (rule.operator === "exists") return !missing;
  if (rule.operator === "missing") return missing;
  if (missing || typeof actual !== typeof rule.value) return false;
  const expected = rule.value;
  switch (rule.operator) {
    case "eq": return actual === expected;
    case "ne": return actual !== expected;
    case "contains": return typeof actual === "string" && typeof expected === "string" && actual.includes(expected);
    case "gt": return typeof actual === "number" && typeof expected === "number" && actual > expected;
    case "gte": return typeof actual === "number" && typeof expected === "number" && actual >= expected;
    case "lt": return typeof actual === "number" && typeof expected === "number" && actual < expected;
    case "lte": return typeof actual === "number" && typeof expected === "number" && actual <= expected;
  }
}

export function evaluateRule(rule: WorkflowRule, input: string): WorkflowBranch {
  return matches(rule, workflowField(readInput(input), rule.field)) ? "yes" : "no";
}

/** Substitute own fields once. Stop expanding as soon as the runner can reject an oversized message. */
export function renderWorkflowText(template: string, input: string): string {
  const data = readInput(input);
  let remaining = WORKFLOW_STEP_OUTPUT_CHARS;
  return template.replace(/\{\{\s*(\$|[\w-]+(?:\.[\w-]+)*)\s*\}\}/gu, (_token, field: string) => {
    if (remaining < 0) return "";
    const value = workflowField(data, field);
    const text = field === "$" ? input : value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
    remaining -= text.length;
    return text;
  });
}

export const WORKFLOW_BATCH_LIMIT = 20;
export function workflowPost(step: Extract<WorkflowStep, { kind: "post" }>, input: string) {
  const values = step.each === undefined ? [input] : workflowField(readInput(input), step.each);
  if (!Array.isArray(values) || values.length > WORKFLOW_BATCH_LIMIT) return null;
  const items: string[] = [];
  let total = 0;
  for (const value of values) {
    const source = typeof value === "string" ? value : JSON.stringify(value);
    let text = step.text?.trim() ? redactSecretsInText(renderWorkflowText(step.text, source)) : source;
    if (step.destination === "board") {
      text = text.trim();
      if (text.length > TODO_TITLE_CHARS) return null;
    }
    total += text.length;
    if (!text.trim() || total > WORKFLOW_STEP_OUTPUT_CHARS) return null;
    items.push(text);
  }
  const output = step.each === undefined ? items[0]! : JSON.stringify(items);
  return output.length <= WORKFLOW_STEP_OUTPUT_CHARS ? { items, output } : null;
}

export interface WorkflowSimulation {
  path: string[];
  actions: string[];
  decisions: Record<string, WorkflowBranch>;
  destinations: ("chat" | "board" | "spending")[];
  modelSteps: number;
  blockedAt?: string;
}

export function simulateWorkflow(graph: WorkflowGraph, input: string): WorkflowSimulation {
  const trace: WorkflowSimulation = {
    path: [], actions: [], destinations: [], decisions: Object.create(null),
    modelSteps: graph.steps.filter((step) => step.kind === "bot" || step.kind === "check").length,
  };
  const starts = startSteps(graph);
  if (starts.length !== 1 || input.length > WORKFLOW_STEP_OUTPUT_CHARS) return { ...trace, blockedAt: starts[0]?.id ?? "" };
  let step = starts[0]!;
  const clean = workflowInputText(input);
  if (clean === null) return { ...trace, blockedAt: step.id };
  let output = clean;
  while (step) {
    if (trace.path.includes(step.id) || trace.path.length >= WORKFLOW_LIMITS.steps) return { ...trace, blockedAt: step.id };
    trace.path.push(step.id);
    if (step.kind === "bot" || step.kind === "check" || step.kind === "note") return { ...trace, blockedAt: step.id };
    if (step.kind === "rule") {
      if (!validRule(step)) return { ...trace, blockedAt: step.id };
      trace.decisions[step.id] = evaluateRule(step, output);
    }
    if (step.kind === "post") {
      const post = workflowPost(step, output);
      if (!post) return { ...trace, blockedAt: step.id };
      output = post.output;
      for (const item of post.items) {
        trace.actions.push(step.destination === "board" ? "Board · " + item : item);
        trace.destinations.push(step.destination ?? "chat");
      }
    }
    const edges = outgoing(graph, step.id);
    const selected = edges.filter((edge) => edge.branch === trace.decisions[step.id]);
    if (selected.length === 0) break;
    const next = stepById(graph, selected[0]!.to);
    if (selected.length > 1 || !next) return { ...trace, blockedAt: step.id };
    step = next;
  }
  return trace;
}

export function sameWorkflowOutcome(a: WorkflowSimulation, b: WorkflowSimulation): boolean {
  return a.blockedAt === b.blockedAt && a.actions.length === b.actions.length && a.actions.every((text, i) => b.actions[i] === text && a.destinations[i] === b.destinations[i]);
}

/** Find the nearest observed numeric threshold that keeps every protected result. Never add a per-record exception. */
export function suggestWorkflowRule(draft: WorkflowGraph, proposed: WorkflowGraph, lockedInputs: string[]): WorkflowGraph | null {
  if (!lockedInputs.length || lockedInputs.length > 50) return null;
  const expected = lockedInputs.map((input) => simulateWorkflow(draft, input));
  const preserves = (graph: WorkflowGraph) => lockedInputs.every((input, i) => sameWorkflowOutcome(expected[i]!, simulateWorkflow(graph, input)));
  if (expected.some((run) => run.blockedAt !== undefined) || preserves(proposed)) return null;
  const revised = structuredClone(proposed);
  for (const step of revised.steps) {
    if (step.kind !== "rule" || typeof step.value !== "number" || !ORDERED.has(step.operator)) continue;
    const original = stepById(draft, step.id);
    if (original?.kind !== "rule" || original.field !== step.field || original.operator !== step.operator || typeof original.value !== "number" || original.value === step.value) continue;
    const requested = step.value;
    const candidates = new Set([original.value]);
    for (const input of lockedInputs) {
      const n = workflowField(readInput(input), step.field);
      if (typeof n !== "number" || !Number.isFinite(n)) continue;
      candidates.add(n);
      if (Number.isSafeInteger(n)) {
        candidates.add(n + 1);
        candidates.add(n - 1);
      }
    }
    for (const value of [...candidates].sort((a, b) => Math.abs(a - requested) - Math.abs(b - requested))) {
      if (value < Math.min(original.value, requested) || value > Math.max(original.value, requested)) continue;
      step.value = value;
      if (preserves(revised)) return revised;
    }
    step.value = requested;
  }
  return null;
}

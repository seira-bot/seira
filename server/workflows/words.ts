import { z } from "zod";

import { WORKFLOW_LIMITS, type Workflow, type WorkflowInput, type WorkflowProblem, type WorkflowStep, type WorkflowWordsInput } from "../../shared/workflows.ts";
import { SHAPE_MESSAGE } from "./validate.ts";

const wordsSchema: z.ZodType<WorkflowWordsInput> = z.strictObject({
  updatedAt: z.number(),
  steps: z.array(z.strictObject({ id: z.string(), text: z.string() })).min(1).max(WORKFLOW_LIMITS.steps),
});

export type WorkflowWordsCheck = { ok: true; value: WorkflowInput } | { ok: false; stale: true } | { ok: false; problem: WorkflowProblem };

function withText(step: WorkflowStep, text: string): WorkflowStep | null {
  switch (step.kind) {
    case "bot": return { ...step, instruction: text };
    case "check": return { ...step, question: text };
    case "post": return { ...step, text };
    default: return null;
  }
}

/** Security invariant: everything but the three texts comes from the saved workflow, never from the caller. */
export function workflowWithWords(body: unknown, saved: Workflow): WorkflowWordsCheck {
  const refused = (code: WorkflowProblem["code"], stepId?: string): WorkflowWordsCheck =>
    ({ ok: false, problem: { code, message: SHAPE_MESSAGE, ...(stepId === undefined ? {} : { stepId }) } });
  const parsed = wordsSchema.safeParse(body);
  if (!parsed.success) return refused("workflow_shape");
  const { updatedAt, steps: changes } = parsed.data;
  if (updatedAt !== saved.updatedAt) return { ok: false, stale: true };
  const steps = [...saved.steps];
  const seen = new Set<string>();
  for (const { id, text } of changes) {
    if (seen.has(id)) return refused("workflow_duplicate_id", id);
    seen.add(id);
    const index = steps.findIndex((step) => step.id === id);
    if (index === -1) return refused("workflow_unknown_step", id);
    const changed = withText(steps[index]!, text);
    if (!changed) return refused("workflow_shape", id);
    steps[index] = changed;
  }
  return { ok: true, value: { name: saved.name, steps, connections: saved.connections, ifUpdatedAt: updatedAt } };
}

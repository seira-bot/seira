import { sameWorkflowOutcome, simulateWorkflow, type WorkflowSimulation } from "../../shared/workflow-rules";
import type { WorkflowGraph, WorkflowStep } from "../../shared/workflows";
import { t } from "@/lib/i18n";
import { KIND_LABEL, outgoing, stepById, stepTitle } from "@/lib/workflow-graph";
import type { WorkflowDraft } from "@/state/workflows";

export { MAX_EXAMPLES, ruleExamples } from "../../shared/workflow-examples";
export type BotName = (id: string) => string | undefined;

export interface Example { input: string; pinned: boolean }
export function compareExample(original: WorkflowGraph, candidate: WorkflowGraph, { input, pinned }: Example) {
  const saved = simulateWorkflow(original, input);
  const proposed = original === candidate ? saved : simulateWorkflow(candidate, input);
  const changed = !sameWorkflowOutcome(saved, proposed);
  return { input, pinned, saved, proposed, changed, conflict: pinned && changed };
}

export function outcome(sim: WorkflowSimulation, graph: WorkflowGraph, botName: BotName): string {
  const results = [...sim.actions];
  if (sim.blockedAt !== undefined) {
    const stopped = stepById(graph, sim.blockedAt);
    if (stopped?.kind === "bot" || stopped?.kind === "check") {
      results.push(t("workflow.review.aiStop", { step: stepTitle(stopped, botName) }));
    } else if (graph.steps.length) {
      results.push(t("workflow.review.incomplete"));
    }
  }
  return results.join(" · ") || t("workflow.review.noPost");
}

export function stepDescription(step: WorkflowStep, botName: BotName): string {
  if (step.kind === "bot") return [stepTitle(step, botName), step.instruction, step.access, step.modelSelection && JSON.stringify(step.modelSelection)].filter(Boolean).join(" · ");
  if (step.kind === "check") return step.question;
  if (step.kind === "post") {
    const target = t(step.destination === "board" ? "workflow.rule.board" : "workflow.rule.chat");
    return [target, step.each && t("workflow.rule.perItem", { field: step.each }), step.text?.trim() ? step.text : t("workflow.step.postTitle")].filter(Boolean).join(" · ");
  }
  if (step.kind === "note") return step.text;
  return stepTitle(step, botName);
}

function describe(graph: WorkflowGraph, step: WorkflowStep, botName: BotName) {
  const routes = outgoing(graph, step.id).map((edge) => {
    const to = stepById(graph, edge.to);
    const label = edge.branch ? t(edge.branch === "yes" ? "workflow.branch.yes" : "workflow.branch.no") : "";
    return [label, to && stepTitle(to, botName)].filter(Boolean).join(" ");
  });
  return [stepDescription(step, botName), ...routes].join(" → ");
}

export function workflowChanges(before: WorkflowDraft, after: WorkflowDraft, botName: BotName) {
  const changes: { label: string; before?: string; after?: string }[] = [];
  if (before.name !== after.name) changes.push({ label: t("workflow.nameLabel"), before: before.name, after: after.name });
  const ids = new Set([...after.steps, ...before.steps].map((step) => step.id));
  for (const id of ids) {
    const former = stepById(before, id);
    const next = stepById(after, id);
    const source = next ?? former;
    if (!source) continue;
    const old = former && describe(before, former, botName);
    const current = next && describe(after, next, botName);
    if (old !== current || former?.kind !== next?.kind) {
      changes.push({ label: t(KIND_LABEL[source.kind]), before: old, after: current });
    }
  }
  return changes;
}

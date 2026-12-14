import type { WorkflowStep } from "../../shared/workflows.ts";
export * from "../../shared/workflow-graph.ts";

export function stepLabel(step: WorkflowStep, botName: (botId: string) => string | undefined): string {
  switch (step.kind) {
    case "input": return "Input";
    case "rule": return "Rule";
    case "bot": return botName(step.botId) ?? "Bot step";
    case "check": return "AI check";
    case "wait": return "Wait";
    case "post": return "Post results";
    case "note": return "Note";
    default: return "Step";
  }
}

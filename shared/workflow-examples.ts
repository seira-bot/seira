import type { WorkflowGraph } from "./workflows.ts";

export const MAX_EXAMPLES = 20;

/** Use synthetic values on both sides of a rule. Reserve one example for absent data. */
export function ruleExamples(graph: WorkflowGraph): string[] {
  const samples = new Set<string>();
  for (const rule of graph.steps) {
    if (rule.kind !== "rule" || !rule.field || rule.field.length > 200) continue;
    const target = rule.value;
    const values = typeof target === "number" ? [target, target - 1, target + 1]
      : typeof target === "boolean" ? [target, !target] : [target ?? "sample", ""];
    for (const value of values) {
      const nested = rule.field === "$" ? value : rule.field.split(".").reduceRight<unknown>((child, key) => ({ [key]: child }), value);
      samples.add(JSON.stringify(nested));
      if (samples.size >= MAX_EXAMPLES - 1) break;
    }
    if (samples.size >= MAX_EXAMPLES - 1) break;
  }
  return [...samples, "{}"];
}

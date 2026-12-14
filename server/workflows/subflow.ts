import { outgoing, stepOrder } from "../../shared/workflow-graph.ts";
import { WORKFLOW_LIMITS, type WorkflowGraph, type WorkflowStep } from "../../shared/workflows.ts";

export function inlineSubflow(graph: WorkflowGraph, slot: string, source: WorkflowGraph): string | null {
  const next = graph.connections.filter((edge) => edge.from === slot);
  if (next.length > 1 || next[0]?.branch) return "Connect the subflow to one next step.";
  const ordered = stepOrder(source);
  if (ordered[0]?.kind === "input" && graph.connections.some((edge) => edge.to === slot)) ordered.shift();
  if (ordered.length === 0) return "The subflow needs a step to run.";
  if (graph.steps.length + ordered.length > WORKFLOW_LIMITS.steps) return "This subflow exceeds the step limit.";
  const prefix = slot.slice(0, 48);
  const names = new Map(ordered.map((item, index) => [item.id, index ? prefix + "_step_" + index : slot]));
  const after = next[0];
  graph.connections = graph.connections.filter((edge) => edge.from !== slot);
  let serial = 0;
  for (const item of ordered) {
    const from = names.get(item.id)!;
    graph.steps.push({ ...item, id: from, position: { x: 0, y: 0 } });
    const links = outgoing(source, item.id);
    for (const edge of links) {
      const to = names.get(edge.to);
      if (!to) return "The subflow has an invalid connection.";
      graph.connections.push({ id: prefix + "_link_" + serial++, from, to, branch: edge.branch });
    }
    if (!after) continue;
    if (item.kind === "rule" || item.kind === "check") {
      if (links.length !== 2) return "Connect both branches in the subflow before you add a next step.";
    } else if (!links.length) {
      graph.connections.push({ id: prefix + "_exit_" + serial++, from, to: after.to });
    }
  }
  if (graph.connections.length > WORKFLOW_LIMITS.connections) return "This subflow exceeds the connection limit.";
  return null;
}

export function placeNewSteps(graph: WorkflowGraph, previous: WorkflowGraph | null): void {
  const old = new Set(previous?.steps.map((item) => item.id));
  const fixed = graph.steps.filter((item) => old.has(item.id));
  const maxY = fixed.reduce((max, item) => Math.max(max, item.position.y), -160);
  const columns = new Map<number, WorkflowStep[]>();
  const rows = new Map<string, number>();
  const depth = (item: WorkflowStep): number => {
    const known = rows.get(item.id);
    if (known !== undefined) return known;
    const parents = graph.connections.filter((edge) => edge.to === item.id);
    const row = parents.reduce((max, edge) => Math.max(max, 1 + depth(graph.steps.find((step) => step.id === edge.from)!)), 0);
    rows.set(item.id, row);
    return row;
  };
  const order = [...stepOrder(graph), ...graph.steps.filter((item) => item.kind === "note")];
  for (const item of order) {
    if (old.has(item.id)) continue;
    const row = depth(item);
    const peers = columns.get(row) ?? [];
    peers.push(item);
    columns.set(row, peers);
  }
  for (const [row, peers] of columns) {
    peers.forEach((step, index) => {
      step.position = { x: 144 * (2 * index + 1 - peers.length), y: maxY + (row + 1) * 160 };
    });
  }
}

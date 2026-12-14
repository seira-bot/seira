import { describe, expect, it } from "vitest";
import { evaluateRule, renderWorkflowText, sameWorkflowOutcome, simulateWorkflow, suggestWorkflowRule, workflowPost } from "./workflow-rules.ts";
import type { WorkflowGraph, WorkflowRule } from "./workflows.ts";

const position = { x: 0, y: 0 };
const threshold = (value: number): WorkflowRule => ({ id: "size", kind: "rule", field: "order.total", operator: "gte", value, position });
const graph = (value: number): WorkflowGraph => ({
  steps: [
    { id: "start", kind: "input", botId: "sales", position },
    threshold(value),
    { id: "ping", kind: "post", text: "Notify {{name}}", position },
    { id: "follow", kind: "post", destination: "board", text: "Follow up with {{name}}", position },
  ],
  connections: [
    { id: "first", from: "start", to: "size" },
    { id: "small", from: "size", to: "follow", branch: "no" },
    { id: "large", from: "size", to: "ping", branch: "yes" },
  ],
});
const order = (total: number) => JSON.stringify({ order: { total }, name: "Ada" });

describe("workflow rules and proposals", () => {
  it("preserves types and reads own properties only", () => {
    const rule = threshold(5);
    expect(evaluateRule(rule, order(5))).toBe("yes");
    expect(evaluateRule(rule, '{"order":{"total":"5"}}')).toBe("no");
    expect(evaluateRule({ ...rule, operator: "missing" }, order(0))).toBe("no");
    expect(evaluateRule({ ...rule, field: "flag", operator: "exists" }, '{"flag":false}')).toBe("yes");
    expect(evaluateRule({ ...rule, field: "flag", operator: "eq", value: false }, '{"flag":false}')).toBe("yes");
    expect(evaluateRule({ ...rule, field: "constructor", operator: "missing" }, "{}")).toBe("yes");
    expect(renderWorkflowText("{{name}} {{constructor}}", '{"name":"{{nested}}"}')).toBe("{{nested}} ");
  });

  it("selects the closest compatible threshold without changing the proposal", () => {
    const draft = graph(5_000_000);
    const proposed = graph(8_000_000);
    const locked = order(7_500_000);
    const before = simulateWorkflow(draft, locked);
    const after = simulateWorkflow(proposed, locked);
    expect(before.actions).toEqual(["Notify Ada"]);
    expect(after.actions).toEqual(["Board · Follow up with Ada"]);
    expect(after.path).toEqual(["start", "size", "follow"]);
    expect(after.modelSteps).toBe(0);
    const fix = suggestWorkflowRule(draft, proposed, [locked, order(4_000_000)])!;
    expect(fix.steps[1]).toEqual(threshold(7_500_000));
    expect(proposed.steps[1]).toEqual(threshold(8_000_000));
    expect(sameWorkflowOutcome(before, simulateWorkflow(fix, locked))).toBe(true);
    expect(sameWorkflowOutcome(after, simulateWorkflow(fix, order(6_000_000)))).toBe(true);
  });

  it("treats a change of destination as an action change even with matching preview text", () => {
    const draft = graph(5);
    const proposed = graph(5);
    proposed.steps[3] = { id: "follow", kind: "post", text: "Board · Follow up with Ada", position };
    expect(sameWorkflowOutcome(simulateWorkflow(draft, order(4)), simulateWorkflow(proposed, order(4)))).toBe(false);
    expect(suggestWorkflowRule(draft, proposed, [order(4)])).toBeNull();
  });

  it("stops before a model call and never guesses its result", () => {
    const mixed = graph(5);
    mixed.steps[2] = { id: "ping", kind: "bot", instruction: "Review", botId: "sales", position };
    expect(simulateWorkflow(mixed, order(5))).toMatchObject({ actions: [], blockedAt: "ping", modelSteps: 1 });
    expect(simulateWorkflow(mixed, order(3)).actions).toEqual(["Board · Follow up with Ada"]);
  });

  it("does not split a malformed list or accept a partial set of Board tasks", () => {
    const action = { id: "p", position, kind: "post", text: "{{name}}", each: "orders", destination: "board" } as const;
    expect(workflowPost(action, '{"orders":[]}')).toEqual({ items: [], output: "[]" });
    expect(workflowPost(action, '{"orders":"x"}')).toBeNull();
    expect(workflowPost(action, JSON.stringify({ orders: [{ name: "abc" }, { name: "x".repeat(121) }] }))).toBeNull();
    expect(workflowPost(action, JSON.stringify({ orders: Array(21).fill({ name: "abc" }) }))).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { workflowInputText } from "./workflow-input.ts";
import { WORKFLOW_STEP_OUTPUT_CHARS } from "./workflows.ts";

describe("workflow input", () => {
  it("keeps numbers, booleans, null, text and JSON strings distinct", () => {
    for (const value of [false, true, 0, null, ["paid", false, 3], { answer: "42" }]) {
      const text = JSON.stringify(value);
      expect(workflowInputText(value)).toBe(text);
      expect(workflowInputText(text)).toBe(text);
    }
    expect(workflowInputText("Order A")).toBe("Order A");
    expect(workflowInputText('"42"')).toBe('"42"');
  });

  it("removes secrets before either the preview or the runner reads the data", () => {
    const input = {
      bill: { amount: 20, token: "private", password: { value: "private" } },
      headers: [{ name: "Authorization", value: "private" }],
    };
    const expected = JSON.stringify({
      bill: { amount: 20, token: "[redacted]", password: "[redacted]" },
      headers: [{ name: "Authorization", value: "[redacted]" }],
    });
    expect(workflowInputText(input)).toBe(expected);
    expect(workflowInputText(JSON.stringify(input))).toBe(expected);
    expect(workflowInputText(expected)).toBe(expected);
  });

  it("rejects values that cannot fit without truncation", () => {
    const text = "x".repeat(WORKFLOW_STEP_OUTPUT_CHARS);
    expect(workflowInputText(text)).toBe(text);
    expect(workflowInputText(text + "x")).toBeNull();
    expect(workflowInputText({ text })).toBeNull();
  });

  it("bounds the depth of parsed text and nested objects", () => {
    const deep = "[".repeat(65) + "true" + "]".repeat(65);
    expect(workflowInputText(deep)).toBeNull();
    expect(workflowInputText(JSON.parse(deep))).toBeNull();
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    expect(workflowInputText(cyclic)).toBeNull();
    expect(workflowInputText(undefined)).toBeNull();
    expect(workflowInputText(Number.POSITIVE_INFINITY)).toBeNull();
  });
});

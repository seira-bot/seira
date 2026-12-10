import { describe, expect, it, vi } from "vitest";

import { callDevsTool, DEVS_TOOL_DEFINITIONS } from "./agents-devs-tools.ts";

const context = () => {
  const apiResponse = vi.fn(async (_path: string, _init: { body: string }) => ({ ok: true, body: { text: "Ready." } }));
  return { apiResponse, context: { client: { apiResponse } } as never };
};
const sent = (call: ReturnType<typeof context>) => JSON.parse(call.apiResponse.mock.calls[0]![1].body) as Record<string, unknown>;

describe("the report_bug tool", () => {
  it("declares kind and about_bots", () => {
    const schema = DEVS_TOOL_DEFINITIONS[0]!.inputSchema as { properties: Record<string, { enum?: string[]; maxItems?: number }> };
    expect(schema.properties.kind!.enum).toEqual(["bug", "feature"]);
    expect(schema.properties.about_bots!.maxItems).toBe(4);
  });

  it("passes a known kind and the named bots on, at most four", async () => {
    const call = context();
    await callDevsTool("report_bug", { went_wrong: "Add dark mode", kind: "feature", about_bots: ["A", " B ", "", "C", "D", "E"] }, call.context);
    expect(sent(call)).toEqual({ went_wrong: "Add dark mode", kind: "feature", about_bots: ["A", "B", "C", "D"] });
  });

  it("leaves out a kind it does not know", async () => {
    const call = context();
    await callDevsTool("report_bug", { went_wrong: "It broke", kind: "question" }, call.context);
    expect(sent(call)).toEqual({ went_wrong: "It broke" });
  });
});

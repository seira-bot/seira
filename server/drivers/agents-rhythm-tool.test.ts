import { describe, expect, it, vi } from "vitest";

import { isReadOnlyAgentTool } from "../agent-tool-policy.ts";
import { callTool, type ToolCallContext } from "./agents-call.ts";
import { availableTools } from "./agents-catalog.ts";
import { catalogProfileFromEnv } from "./agents-catalog-profile.ts";
import { callPersonRhythmTool, PERSON_RHYTHM_TOOL, PERSON_RHYTHM_TOOL_DEFINITION } from "./agents-rhythm-tool.ts";

const context = (answer: { ok: boolean; body: Record<string, unknown> }) => ({ client: { apiResponse: vi.fn(async () => answer) } }) as unknown as ToolCallContext;

describe("the person_rhythm tool", () => {
  it("is read-only and listed to every bot", () => {
    expect(isReadOnlyAgentTool(PERSON_RHYTHM_TOOL)).toBe(true);
    for (const env of [{}, { SEIRA_CHIEF_OF_STAFF: "1" }, { SEIRA_ROOM_TURN: "1" }]) {
      const tools = availableTools(catalogProfileFromEnv({ SEIRA_BOT_ID: "bot", ...env })).map((tool) => tool.name);
      expect(tools).toContain(PERSON_RHYTHM_TOOL);
    }
  });
  it("reaches the route by name and hands back its answer or its error", async () => {
    const asked = context({ ok: true, body: { text: "usually starts" } });
    await expect(callTool(PERSON_RHYTHM_TOOL, {}, asked)).resolves.toEqual({ text: "usually starts" });
    expect(asked.client.apiResponse).toHaveBeenCalledWith("/api/internal/rhythm");
    await expect(callPersonRhythmTool(context({ ok: false, body: { error: "no" } }))).resolves.toEqual({ text: "no", isError: true });
    await expect(callPersonRhythmTool(context({ ok: false, body: {} }))).resolves.toMatchObject({ isError: true });
  });
  it("takes no arguments", () => {
    expect(Object.keys(PERSON_RHYTHM_TOOL_DEFINITION.inputSchema.properties)).toEqual([]);
  });
});

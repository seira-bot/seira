// The agents catalog's person_rhythm tool: when the owner is usually around, from how they use Seira. The internal route
// (server/routes/rhythm-internal.ts) decides whose conversation may read it.
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";

export const PERSON_RHYTHM_TOOL = "person_rhythm";

export async function callPersonRhythmTool(context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, body } = await context.client.apiResponse("/api/internal/rhythm");
  return ok ? { text: String(body.text ?? "") } : { text: String(body.error ?? "The person's rhythm could not be read. Do not guess their hours."), isError: true };
}

export const PERSON_RHYTHM_TOOL_DEFINITION = {
  name: PERSON_RHYTHM_TOOL,
  description: "When the person is usually around, learned from how they use Seira: when they start and stop, which hours they reply fastest, and when they have meetings. Times are local and can be wrong. Says it is still learning, with the days left, until it knows enough.",
  inputSchema: { type: "object", additionalProperties: false, properties: {} },
};

import type { Json } from "./agents-client.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";

export const TASK_MARK_TOOL = "react_to_task";

export async function callTaskMarkTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const r = await context.client.apiResponse("/api/internal/task-mark", {
    method: "POST",
    body: JSON.stringify({ fromBotId: context.botId, fromThreadId: context.threadId, reaction: args.reaction }),
  });
  if (!r.ok) return { text: `No mark: ${String(r.body.error ?? "the request was refused.")} Carry on without it.`, isError: true };
  return { text: `Marked the person's message ${String(r.body.emoji ?? "")}. Now do what the mark says.` };
}

export const TASK_MARK_TOOL_DEFINITION = {
  name: TASK_MARK_TOOL,
  description:
    "Mark the person's message that started this turn, as a teammate marks a task. ready 🫡: you take it on now. " +
    "understood 👌: a note, nothing to do. unsure 🤔: you need an answer first; ask it this turn. " +
    "Call it once, early, when the person gave you a task or a note; skip small talk and quick questions. " +
    "Seira adds 👀, ✅ and ⚠️ itself.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      reaction: { type: "string", enum: ["ready", "understood", "unsure"] },
    },
    required: ["reaction"],
  },
};

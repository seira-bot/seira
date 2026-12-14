import { WORKFLOW_LIMITS, WORKFLOW_OPERATORS } from "../../shared/workflows.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const WORKFLOW_TOOL_NAMES: ReadonlySet<string> = new Set(["workflow"]);
export const WORKFLOWS_ROUTE = "/api/internal/workflows";

export const WORKFLOW_TOOL_DEFINITION = {
  name: "workflow",
  description:
    "Use trigger_info action=workflows first. Read by workflow_id. Propose a graph for review. For edits, copy if_updated_at and proposal_created_at from read. Supply only changed steps by ID. Connections replace all links. Start with input for rules without AI, or bot. Simulate with sample strings. Simulation stops at AI. Diagnose by workflow_id and optional run_id. Only create saves ordered bot steps directly. A check in create stops on No.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["create", "read", "propose", "simulate", "diagnose"] },
      workflow_id: { type: "string" },
      run_id: { type: "string" },
      if_updated_at: { type: "integer" },
      proposal_created_at: { type: "integer" },
      name: { type: "string", minLength: 1, maxLength: WORKFLOW_LIMITS.name },
      samples: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", maxLength: 4000 }, description: "Synthetic JSON or plain text. Exclude private data." },
      remove_step_ids: { type: "array", items: { type: "string" } },
      connections: {
        type: "array", maxItems: WORKFLOW_LIMITS.connections,
        items: {
          type: "object", additionalProperties: false, required: ["from", "to"],
          properties: {
            id: { type: "string" }, from: { type: "string" }, to: { type: "string" },
            branch: { type: "string", enum: ["yes", "no"], description: "Only for rule or check." },
          },
        },
      },
      steps: {
        type: "array",
        minItems: 1,
        maxItems: WORKFLOW_LIMITS.steps,
        description: "Give each graph step an ID. Use bot, check, wait or post for ordered create.",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string" },
            kind: { type: "string", enum: ["input", "rule", "bot", "check", "wait", "post", "note", "subflow"] },
            workflow_id: { type: "string", description: "Subflow only. Copy a saved workflow of this bot." },
            destination: { type: "string", enum: ["board", "chat"], description: "Post a Board task or a chat message." },
            each: { type: "string", description: "Post per item in this array field. Limit 20." },
            field: { type: "string", description: "Use a dotted path or $ for the input." },
            operator: { type: "string", enum: WORKFLOW_OPERATORS },
            value: { type: ["string", "number", "boolean"] },
            text: { type: "string", description: "Note or post template. Use {{field}} for data." },
            instruction: { type: "string", maxLength: WORKFLOW_LIMITS.instruction },
            bot_id: { type: "string", description: "Only create may specify another managed bot." },
            question: { type: "string", maxLength: WORKFLOW_LIMITS.question },
            minutes: { type: "integer", minimum: 1, maximum: WORKFLOW_LIMITS.waitMinutes },
          },
          required: ["kind"],
        },
      },
    },
    required: ["action"],
  },
};

export async function callWorkflowTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const action = args.action ?? "create";
  if (typeof action !== "string" || !WORKFLOW_TOOL_DEFINITION.inputSchema.properties.action.enum.includes(action)) {
    return { text: "Choose create, read, propose, simulate or diagnose.", isError: true };
  }
  if (action === "create" && (args.workflow_id || args.connections || args.remove_step_ids)) {
    return { text: "Use action=propose for a connected graph or an edit.", isError: true };
  }
  const request = action === "create" ? { name: args.name, steps: args.steps } : args;
  const { ok, status, body } = await context.client.apiResponse(WORKFLOWS_ROUTE, {
    method: "POST",
    body: JSON.stringify({ ...request, fromBotId: context.botId, fromThreadId: context.threadId }, (_key, value) => value === null ? undefined : value),
  });
  if (!ok) {
    const error = typeof body.error === "string" ? body.error : `HTTP ${status}`;
    if (action !== "create") return { text: error, isError: true };
    return { text: `The workflow was not saved: ${error}\n\nDo not claim it was saved. Fix what the error says, or tell the person plainly what is missing.`, isError: true };
  }
  if (action !== "create") {
    const notice = action === "propose" ? "Pending review in Automations → Workflows. Do not activate or link this proposal.\n" : "";
    return { text: notice + JSON.stringify(body) };
  }
  const workflow = body.workflow as { id?: unknown; name?: unknown; steps?: unknown } | undefined;
  return {
    text: `Saved the workflow “${String(workflow?.name ?? args.name)}” (workflow id ${String(workflow?.id)}, ${String(workflow?.steps)} steps). The person finds it under Automations → Workflows. It runs only when an automation uses it: to run it on a schedule, call trigger with when=schedule and workflow_id.`,
  };
}

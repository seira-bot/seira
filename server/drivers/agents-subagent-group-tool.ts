type GroupApi = (path: string, init: { method: string; body: string }) => Promise<Record<string, unknown>>;

export const PROPOSE_HELPERS_TOOL = {
  name: "propose_helpers",
  description: "Propose a group of 1 to 5 helper tasks for this chat, each on a model you name. The person sees the plan and approves or stops it; you can't start it, so end your turn after calling this. The results come back here as one message. If it is refused, each problem is named: correct the proposal and call again, but ask the person before you name a model or provider they did not ask for. If the person wants changes, propose again: the new plan takes the place of the one that waits.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      tasks: {
        type: "array", minItems: 1, maxItems: 5,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string", description: "Short and lowercase, unique in the group, such as \"api-review\"." },
            title: { type: "string", maxLength: 120, description: "One line that tells the person what the task is." },
            instructions: { type: "string", maxLength: 12_000, description: "Complete instructions: a helper does not see this chat." },
            job: { type: "string", enum: ["research", "review", "write"] },
            access: { type: "string", enum: ["none", "read", "write"], description: "Files: research none (default) or read, review read (default) or none, write always write. A write task changes a copy that only later tasks see, never the person's own files. At the end the person brings its changes into this chat's folder or discards them, on the card; you can't do either. Its result has to say what it changed." },
            writes: { type: "array", maxItems: 20, items: { type: "string" }, description: "For job write: the files and folders it may change, relative to this chat's folder; \".\" is all of it. End a new folder with \"/\". Two tasks can't share one." },
            after: { type: "array", maxItems: 5, items: { type: "string" }, description: "Ids of tasks that must be completed first; their results are given to it." },
            models: {
              type: "array", minItems: 1, maxItems: 5, description: "Tried in this order; one entry means only that model.",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  provider: { type: "string", description: "instanceId as list_models gives it." },
                  model: { type: "string", description: "Model id as list_models gives it." },
                  effort: { type: "string" },
                  variant: { type: "string" },
                },
                required: ["model"],
              },
            },
            approvalMode: { type: "string", description: "For job write only: a level no higher than this chat's. Default: this chat's." },
          },
          required: ["id", "title", "instructions", "job", "models"],
        },
      },
    },
    required: ["tasks"],
  },
};

export async function callProposeHelpersTool(args: Record<string, unknown>, api: GroupApi): Promise<{ text: string; isError?: boolean }> {
  const r = await api("/api/internal/subagent-groups", { method: "POST", body: JSON.stringify({ tasks: args.tasks }) });
  if (r.error) return { text: `Couldn't propose those helper tasks:\n${String(r.error)}`, isError: true };
  const tasks = Array.isArray(r.tasks) ? r.tasks as Array<Record<string, unknown>> : [];
  return { text: `Proposed, and shown in the chat:\n${tasks.map((task) => `- ${String(task.title)}: ${String(task.instanceId)} / ${String(task.model)}`).join("\n")}\nNothing runs until the person approves it: say so in one short line and end your turn; do not do the work here.` };
}

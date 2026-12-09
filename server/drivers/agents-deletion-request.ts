import type { Json } from "./agents-client.ts";

export function deletionRequest(args: Json): { body: Json; subject: string } {
  const department = typeof args.department === "string" && args.department.trim() ? args.department : undefined;
  return {
    body: { ...(department !== undefined ? { department } : {}), ...(department === undefined || args.bot_id !== undefined ? { targetBotId: args.bot_id } : {}), reason: args.reason },
    subject: department !== undefined ? "the requested department removal" : "the requested bot deletion",
  };
}

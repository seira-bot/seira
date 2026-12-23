// The internal calls behind the WhatsApp tools of a bot. Runs inside index.ts's /api/internal/ block after the capability
// bearer is checked. Security: the bot, the conversation and the turn are the capability's. The body has only what the
// model wrote, and server/whatsapp/agent-tools.ts checks every part of it against the records of the number.
import type { ServerResponse } from "node:http";

import type { json as sendJson } from "../harness/http.ts";
import type { WhatsAppCaller } from "../whatsapp/agent-tools.ts";
import type { WhatsAppHost } from "../whatsapp/host.ts";
import { PASS } from "./table.ts";

export interface WhatsAppToolRouteContext {
  method: string;
  path: string;
  res: ServerResponse;
  json: typeof sendJson;
  readBody: () => Promise<unknown>;
  caller(): WhatsAppCaller;
}

const TOOLS: ReadonlyMap<string, string> = new Map([
  ["/api/internal/whatsapp/reply", "whatsapp_reply"],
  ["/api/internal/whatsapp/send", "whatsapp_send"],
  ["/api/internal/whatsapp/read", "whatsapp_read"],
  ["/api/internal/whatsapp/handoff", "whatsapp_handoff"],
]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function createWhatsAppToolRoutes({ enabled, host }: { enabled(): boolean; host: Pick<WhatsAppHost, "tool"> }) {
  return async ({ method, path, res, json, readBody, caller }: WhatsAppToolRouteContext): Promise<typeof PASS | void> => {
    const tool = TOOLS.get(path);
    if (tool === undefined) return PASS;
    if (!enabled()) return void json(res, 404, { error: "Not found." });
    if (method !== "POST") return void json(res, 405, { error: "method not allowed" });
    const body = await readBody();
    if (!isRecord(body) || !isRecord(body.args)) return void json(res, 400, { error: "Give the arguments of the tool." });
    const answer = await host.tool(tool, caller(), body.args);
    return void (answer.ok ? json(res, 200, { text: answer.text }) : json(res, 409, { error: answer.error }));
  };
}

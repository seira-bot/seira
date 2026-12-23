// Seira's own timing of each agents tool call, sent to the harness before the call's answer goes back to the engine, so the
// receipt is in the turn before the engine can end it and the trace shows the server's measure on every engine. A lost
// receipt costs only the timing, never the call.
import { errorLine, toolDetail } from "../usage-trace/detail.ts";
import type { Json } from "./agents-client.ts";
import type { ToolCallContext } from "./agents-call.ts";
import { WHATSAPP_TOOL_NAMES } from "./agents-whatsapp-tools.ts";

const RECEIPT_TIMEOUT_MS = 2_000;

/** Resolves once the harness has the receipt, or once it could not be delivered; never rejects. */
export async function sendToolReceipt(context: Pick<ToolCallContext, "client">, name: string, args: Json, startedAt: number, outcome: { ok: boolean; error?: string }): Promise<void> {
  // What a bot looks for in a WhatsApp chat is as private as the chat.
  const shown = !WHATSAPP_TOOL_NAMES.has(name);
  const detail = shown ? toolDetail(name, args) : undefined;
  const error = outcome.ok || !shown ? undefined : errorLine(outcome.error);
  const body = JSON.stringify({ name, startedAt, endedAt: Date.now(), ok: outcome.ok, ...(detail ? { detail } : {}), ...(error ? { error } : {}) });
  try {
    await context.client.apiResponse("/api/internal/tool-timing", { method: "POST", body, signal: AbortSignal.timeout(RECEIPT_TIMEOUT_MS) });
  } catch {
  }
}

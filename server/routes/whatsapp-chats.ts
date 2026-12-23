// The chats of the native WhatsApp. POST answer-now ends the quiet period that starts when the person writes from their
// own phone, and POST unsend deletes a message that a bot sent for everyone, while WhatsApp still allows it. Security invariants: admin scope, as for the other WhatsApp settings, and no answer says more about a chat
// than the request already names.
import type { UnsendResult, WhatsAppHost } from "../whatsapp/host.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface WhatsAppChatRouteDeps {
  /** The preview gate. Off: every path answers as if it did not exist. */
  enabled(): boolean;
  host: Pick<WhatsAppHost, "endQuiet" | "unsend">;
}

const PATH = /^\/api\/whatsapp\/numbers\/([A-Za-z0-9_-]{1,64})\/chats\/([^/]{1,400})\/(?:answer-now|messages\/([A-Za-z0-9._-]{1,128})\/unsend)$/u;

const UNSEND: Record<UnsendResult, [number, object]> = {
  unsent: [200, { ok: true }],
  no_message: [404, { error: "No such message of a bot.", code: "no_message" }],
  too_late: [409, { error: "WhatsApp no longer allows this message to be unsent.", code: "too_late" }],
  failed: [502, { error: "WhatsApp didn't unsend the message.", code: "failed" }],
  not_running: [409, { error: "WhatsApp is not running.", code: "not_running" }],
};

export function createWhatsAppChatRoutes({ enabled, host }: WhatsAppChatRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json }) => {
    const match = PATH.exec(path);
    if (!match) return PASS;
    req.resume();
    if (!enabled()) return void json(res, 404, { error: "Not found.", code: "not_available" });
    if (!auth.scopes.includes("admin")) return void json(res, 403, { error: "Only an admin can change WhatsApp.", code: "forbidden" });
    if (method !== "POST") return void json(res, 405, { error: "method not allowed", code: "bad_method" });
    // A page of another origin cannot send this type without asking first.
    const contentType = String(req.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
    if (contentType !== "application/json") return void json(res, 415, { error: "content-type must be application/json", code: "bad_type" });
    let chat: string;
    try {
      chat = decodeURIComponent(match[2]!);
    } catch {
      return void json(res, 400, { error: "No such chat.", code: "no_chat" });
    }
    if (match[3] !== undefined) {
      const [status, body] = UNSEND[await host.unsend(match[1]!, chat, match[3])];
      return void json(res, status, body);
    }
    const result = host.endQuiet(match[1]!, chat);
    if (result === "ended") return void json(res, 200, { ok: true });
    return void (result === "no_chat"
      ? json(res, 404, { error: "No such chat.", code: "no_chat" })
      : json(res, 409, { error: "WhatsApp is not running.", code: "not_running" }));
  };
}

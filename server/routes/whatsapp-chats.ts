// The chats of the native WhatsApp. GET chats gives the list of one number under one chip, GET chats/:id/messages the
// newest messages of one chat, and POST chats/:id/seen says that the person saw them. POST chats/:id/private turns Keep
// private on, which deletes the messages and files of the chat, or off. POST answer-now ends the quiet period
// that starts when the person writes from their own phone, and POST unsend deletes a message that a bot sent for everyone,
// while WhatsApp still allows it. POST chats/:id/older asks the phone for older messages, and answers when they are stored
// or when the phone took too long.
// Security invariants: only the owner of this server gets here, no answer may be cached, a chat in Keep private gives no
// message, and no error text holds a word, a name or a phone number of a chat.
import { z } from "zod";

import { WHATSAPP_CHAT_FILTERS, WHATSAPP_PAGE, WHATSAPP_PAGE_MAX, type WhatsAppChatFilter } from "../../shared/whatsapp-chats.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { UnsendResult, WhatsAppHost } from "../whatsapp/host.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { ownerRefusal, type WhatsAppOwnerGate } from "./whatsapp-links.ts";

export interface WhatsAppChatRouteDeps extends WhatsAppOwnerGate {
  host: Pick<WhatsAppHost, "endQuiet" | "unsend" | "inbox" | "older" | "settings">;
  record(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
}

const ACTION = /^\/api\/whatsapp\/numbers\/([A-Za-z0-9_-]{1,64})\/chats\/([^/]{1,400})\/(?:answer-now|messages\/([A-Za-z0-9._-]{1,128})\/unsend)$/u;
const INBOX = /^\/api\/whatsapp\/numbers\/([A-Za-z0-9_-]{1,64})\/chats(?:\/(c_[0-9a-f]{20})\/(messages|seen|private|older))?$/u;

const seenBody = z.strictObject({ seen: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) });

const privateBody = z.strictObject({ on: z.boolean() });

const UNSEND: Record<UnsendResult, [number, object]> = {
  unsent: [200, { ok: true }],
  no_message: [404, { error: "No such message of a bot.", code: "no_message" }],
  too_late: [409, { error: "WhatsApp no longer allows this message to be unsent.", code: "too_late" }],
  failed: [502, { error: "WhatsApp didn't unsend the message.", code: "failed" }],
  not_running: [409, { error: "WhatsApp is not running.", code: "not_running" }],
};

/** How many rows a request asks for, or undefined when it asks for something that is not a count. */
function limitOf(query: URLSearchParams): number | undefined {
  const asked = query.get("limit");
  if (asked === null) return WHATSAPP_PAGE;
  return /^[1-9]\d{0,4}$/u.test(asked) && Number(asked) <= WHATSAPP_PAGE_MAX ? Number(asked) : undefined;
}

export function createWhatsAppChatRoutes({ host, record, ...gate }: WhatsAppChatRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    const action = ACTION.exec(path);
    const read = INBOX.exec(path);
    if (!action && !read) return PASS;
    res.setHeader("cache-control", "no-store");
    const refuse = (status: number, error: string, code: string) => {
      req.resume();
      return void json(res, status, { error, code });
    };
    const refused = ownerRefusal(gate, auth);
    if (refused) return refuse(refused.status, refused.error, refused.code);
    const noChat = () => refuse(404, "No such chat.", "no_chat");
    const notRunning = () => refuse(409, "WhatsApp is not running.", "not_running");

    if (read && (read[3] === undefined || read[3] === "messages")) {
      if (method !== "GET") return refuse(405, "method not allowed", "bad_method");
      const limit = limitOf(url.searchParams);
      const filter = url.searchParams.get("filter") ?? "all";
      if (limit === undefined || !(WHATSAPP_CHAT_FILTERS as readonly string[]).includes(filter)) return refuse(400, "This cannot be shown.", "bad_query");
      const inbox = host.inbox();
      if (!inbox) return notRunning();
      if (read[2] !== undefined) {
        const page = inbox.read(read[1]!, read[2], limit);
        return page ? void json(res, 200, page) : noChat();
      }
      const page = inbox.list(read[1]!, filter as WhatsAppChatFilter, limit);
      return page ? void json(res, 200, page) : refuse(404, "No such number.", "no_number");
    }

    if (method !== "POST") return refuse(405, "method not allowed", "bad_method");
    // A page of another origin cannot send this type without asking first.
    const contentType = String(req.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
    if (contentType !== "application/json") return refuse(415, "content-type must be application/json", "bad_type");
    if (read?.[3] === "private") {
      const body = privateBody.safeParse(await readBody(req, 1_024));
      if (!body.success) return refuse(400, "This cannot be saved.", "bad_body");
      const settings = host.settings();
      if (!settings) return notRunning();
      const result = settings.keepPrivate(read[1]!, read[2]!, body.data.on);
      if (result === "no_number") return refuse(404, "No such number.", "no_number");
      if (result === "no_chat") return noChat();
      if (result === "failed") return refuse(500, "Keep private could not be changed. Try again.", "failed");
      record(auth, { category: "engine", action: body.data.on ? "whatsapp.private" : "whatsapp.private_off", target: { kind: "app", name: "WhatsApp" } });
      return void json(res, 200, { ok: true });
    }
    if (read?.[3] === "older") {
      req.resume();
      const older = host.older();
      if (!older) return notRunning();
      const asked = older.ask(read[1]!, read[2]!);
      return asked ? void json(res, 200, { result: await asked }) : noChat();
    }
    if (read) {
      const body = seenBody.safeParse(await readBody(req, 1_024));
      if (!body.success) return refuse(400, "This cannot be saved.", "bad_body");
      const inbox = host.inbox();
      if (!inbox) return notRunning();
      return inbox.see(read[1]!, read[2]!, body.data.seen) ? void json(res, 200, { ok: true }) : noChat();
    }

    req.resume();
    const [, number, named, message] = action!;
    let chat: string;
    try {
      chat = decodeURIComponent(named!);
    } catch {
      return refuse(400, "No such chat.", "no_chat");
    }
    if (message !== undefined) {
      const [status, body] = UNSEND[await host.unsend(number!, chat, message)];
      return void json(res, status, body);
    }
    const result = host.endQuiet(number!, chat);
    if (result === "ended") return void json(res, 200, { ok: true });
    return result === "no_chat" ? noChat() : notRunning();
  };
}

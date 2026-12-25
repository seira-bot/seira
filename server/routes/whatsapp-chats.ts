// The chats of the native WhatsApp. GET chats gives the list of one number under one chip, GET chats/:id/messages the
// newest messages of one chat, and POST chats/:id/seen says that the person saw them. POST chats/:id/private turns Keep
// private on, which deletes the messages and files of the chat, or off. POST answer-now ends the quiet period
// that starts when the person writes from their own phone, POST hand-to gives the chat to another bot or department of the
// number, and POST unsend deletes a message that a bot sent for everyone, while WhatsApp still allows it. POST chats/:id/older
// asks the phone for older messages, and answers when they are stored or when the phone took too long. GET
// chats/:id/messages/:seq/file opens a file of a message, downloading it first when it is not in the cache.
// Security invariants: only the owner of this server gets here, no answer may be cached, a chat in Keep private gives no
// message or file, a file is always an attachment that a browser does not run, and no error text holds a word, a name
// or a phone number of a chat.
import { createReadStream, lstatSync } from "node:fs";

import { z } from "zod";

import { WHATSAPP_CHAT_FILTERS, WHATSAPP_PAGE, WHATSAPP_PAGE_MAX, type WhatsAppChatFilter } from "../../shared/whatsapp-chats.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import { extensionForFileMime, extensionForMime } from "../attachments.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { WhatsAppHost } from "../whatsapp/host.ts";
import type { MediaCacheError } from "../whatsapp/media-cache.ts";
import type { UnsendResult } from "../whatsapp/person-actions.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { ownerRefusal, type WhatsAppOwnerGate } from "./whatsapp-links.ts";

export interface WhatsAppChatRouteDeps extends WhatsAppOwnerGate {
  host: Pick<WhatsAppHost, "person" | "inbox" | "older" | "settings" | "file">;
  record(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
}

const ACTION = /^\/api\/whatsapp\/numbers\/([A-Za-z0-9_-]{1,64})\/chats\/(c_[0-9a-f]{20})\/(answer-now|hand-to|messages\/(\d{1,15})\/unsend)$/u;
const INBOX = /^\/api\/whatsapp\/numbers\/([A-Za-z0-9_-]{1,64})\/chats(?:\/(c_[0-9a-f]{20})\/(messages|seen|private|older))?$/u;
const FILE = /^\/api\/whatsapp\/numbers\/([A-Za-z0-9_-]{1,64})\/chats\/(c_[0-9a-f]{20})\/messages\/(\d{1,15})\/file$/u;

const FILE_NOT_FOUND: ReadonlySet<MediaCacheError> = new Set(["not_found", "no_media"]);
const FILE_NOT_CONNECTED: ReadonlySet<MediaCacheError> = new Set(["not_connected", "not_linked"]);
const FILE_NOT_RUNNING: ReadonlySet<MediaCacheError> = new Set(["closed", "shutting_down", "child_exited", "unavailable", "removed", "unknown_number"]);

/** The extension of a photo, video, sound or document type that Seira knows. Scripts, HTML and SVG have none. */
function extensionOf(type: string): string | null {
  return extensionForMime(type) ?? extensionForFileMime(type);
}

/** The type that the sender gave when Seira knows it, or a type that no browser runs as a page. */
export function safeWhatsAppFileType(mime: string): string {
  const type = mime.split(";", 1)[0]!.trim().toLowerCase();
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(type) || !extensionOf(type)) return "application/octet-stream";
  return type;
}

/**
 * The file name as an attachment, without a path, bidi controls or anything that can break the header. WhatsApp names
 * only documents, so any other file gets its name from its safe `type`.
 */
export function whatsAppFileDisposition(name: string | null, type = ""): string {
  const base = (name ?? "")
    .toWellFormed()
    .split(/[\\/]/u).pop()!
    .replace(/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, "")
    .trim() || `file${extensionOf(type) ?? ""}`;
  const fallback = base.replace(/[^\x20-\x7e]|["\\]/gu, "_") || "file";
  const encoded = encodeURIComponent(base).replace(/['()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

const seenBody = z.strictObject({ seen: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) });

const privateBody = z.strictObject({ on: z.boolean() });

const handToBody = z.strictObject({ kind: z.enum(["bot", "department"]), id: z.string().min(1).max(200) });

const UNSEND: Record<UnsendResult, [number, object]> = {
  unsent: [200, { ok: true }],
  no_message: [404, { error: "No such message of a bot.", code: "no_message" }],
  too_late: [409, { error: "WhatsApp no longer allows this message to be unsent.", code: "too_late" }],
  failed: [502, { error: "WhatsApp didn't unsend the message.", code: "failed" }],
  unsure: [504, { error: "It is not known if the message is gone.", code: "unsure" }],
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
    const file = FILE.exec(path);
    if (!action && !read && !file) return PASS;
    res.setHeader("cache-control", "no-store");
    const refuse = (status: number, error: string, code: string) => {
      req.resume();
      return void json(res, status, { error, code });
    };
    const refused = ownerRefusal(gate, auth);
    if (refused) return refuse(refused.status, refused.error, refused.code);
    const noChat = () => refuse(404, "No such chat.", "no_chat");
    const notRunning = () => refuse(409, "WhatsApp is not running.", "not_running");

    if (file) {
      if (method !== "GET") return refuse(405, "method not allowed", "bad_method");
      let result;
      try {
        result = await host.file(file[1]!, file[2]!, Number(file[3]));
      } catch {
        return refuse(502, "WhatsApp couldn't open this file.", "failed");
      }
      // A client that left during the download gives no second `close`, so the file would stay open.
      if (res.destroyed) return;
      if (result === "not_running") return notRunning();
      if (result === "no_number") return refuse(404, "No such number.", "no_number");
      if (result === "no_chat") return noChat();
      if (!result.ok) {
        const error = result.error;
        if (FILE_NOT_FOUND.has(error)) return refuse(404, "This file isn't there any more.", "not_found");
        if (FILE_NOT_CONNECTED.has(error)) return refuse(409, "WhatsApp isn't connected.", "not_connected");
        if (FILE_NOT_RUNNING.has(error)) return notRunning();
        if (error === "too_large") return refuse(413, "This file is too large to open.", "too_large");
        if (error === "timeout") return refuse(504, "The phone didn't answer.", "timeout");
        if (error === "cleared") return refuse(409, "The downloaded files were cleared. Try again.", "cleared");
        return refuse(502, "WhatsApp couldn't open this file.", "failed");
      }
      let stat: ReturnType<typeof lstatSync> | undefined;
      try {
        stat = lstatSync(result.path, { throwIfNoEntry: false });
      } catch {
        stat = undefined;
      }
      if (!stat?.isFile()) return refuse(404, "This file isn't there any more.", "not_found");
      const type = safeWhatsAppFileType(result.mime);
      res.writeHead(200, {
        "content-type": type,
        "content-length": String(stat.size),
        "content-disposition": whatsAppFileDisposition(result.name, type),
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox; default-src 'none'",
        "cache-control": "no-store",
      });
      const stream = createReadStream(result.path);
      stream.on("error", () => res.destroy());
      res.on("close", () => stream.destroy());
      stream.pipe(res);
      return;
    }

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

    const [, number, chat, act, message] = action!;
    if (act === "hand-to") {
      const body = handToBody.safeParse(await readBody(req, 1_024));
      if (!body.success) return refuse(400, "This cannot be saved.", "bad_body");
      // Asked after the body came: WhatsApp can stop meanwhile.
      const result = host.person()?.handTo(number!, chat!, body.data);
      if (result === undefined) return notRunning();
      if (result === "cannot") return refuse(409, "This one can't answer this chat.", "cannot");
      return result === "handed" ? void json(res, 200, { ok: true }) : noChat();
    }
    req.resume();
    const person = host.person();
    if (!person) return notRunning();
    if (message !== undefined) {
      const [status, body] = UNSEND[await person.unsend(number!, chat!, Number(message))];
      return void json(res, status, body);
    }
    return person.endQuiet(number!, chat!) === "ended" ? void json(res, 200, { ok: true }) : noChat();
  };
}

// Links a WhatsApp number: POST links starts it, GET links/:id gives the current code and the status, DELETE links/:id
// cancels it, and PUT numbers/:id/setup saves the name and who handles the number. GET numbers lists the numbers, PATCH
// numbers/:id renames one, and DELETE numbers/:id removes it with its chats and signs its device out.
// Security invariants: a QR code and a pairing code give access to the person's WhatsApp account. Only the owner of this
// server gets here, a code goes only to the person who started that link, every other request for it gets the same answer
// as a link that does not exist, no answer may be cached, and no error text or Activity row holds a code or a phone number.
import { z } from "zod";

import { normalizeLinkPhone } from "../../shared/whatsapp-link.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { WhatsAppHost } from "../whatsapp/host.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { WHATSAPP_AGENT_REFUSAL } from "./whatsapp-agent.ts";

export interface WhatsAppOwnerGate {
  /** The preview gate. Off: every path answers as if it did not exist. */
  enabled(): boolean;
  /** A server only one person uses. */
  available(): boolean;
  /** The request comes from that one person. */
  owner(auth: RequestAuth): boolean;
}

/** Why this request may not reach the linked numbers, or null for the owner. */
export function ownerRefusal({ enabled, available, owner }: WhatsAppOwnerGate, auth: RequestAuth): { status: number; error: string; code: string } | null {
  if (!enabled()) return { status: 404, error: "Not found.", code: "not_available" };
  if (!auth.scopes.includes("admin")) return { status: 403, error: "Only an admin can change WhatsApp.", code: "forbidden" };
  if (!available()) return { status: 403, error: WHATSAPP_AGENT_REFUSAL, code: "not_available_here" };
  if (!owner(auth)) return { status: 403, error: "Only the owner of this Seira can change WhatsApp.", code: "forbidden" };
  return null;
}

export interface WhatsAppLinkRouteDeps extends WhatsAppOwnerGate {
  /** Who sends the request. Two requests of one person have the same key. */
  person(auth: RequestAuth): string;
  host: Pick<WhatsAppHost, "links" | "numbers">;
  record(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
}

const LINKS = "/api/whatsapp/links";
const LINK = /^\/api\/whatsapp\/links\/([A-Za-z0-9_-]{1,64})$/u;
const NUMBERS = "/api/whatsapp/numbers";
const NUMBER = /^\/api\/whatsapp\/numbers\/([A-Za-z0-9_-]{1,64})$/u;
const SETUP = /^\/api\/whatsapp\/numbers\/([A-Za-z0-9_-]{1,64})\/setup$/u;

const linkAgain = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u).optional();
const startBody = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("qr"), number: linkAgain }),
  z.strictObject({ method: z.literal("code"), phone: z.string().max(40), number: linkAgain }),
]);
const renameBody = z.strictObject({ name: z.string().trim().min(1).max(60) });

const scope = z.enum(["all", "new", "chosen"]);
const holderId = z.string().min(1).max(200);
const setupBody = z.strictObject({
  name: z.string().trim().min(1).max(60).optional(),
  holder: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("bot"), id: holderId, scope }),
    z.strictObject({ kind: z.literal("department"), id: holderId, scope, pick: z.enum(["free", "turns"]) }),
  ]).nullable(),
});

const SETUP_REFUSED = {
  no_number: { status: 404, error: "No such number." },
  no_holder: { status: 409, error: "This bot or department is not there any more. Choose another one." },
  already_set: { status: 409, error: "Somebody handles this number already." },
} as const;

export function createWhatsAppLinkRoutes({ person, host, record, ...gate }: WhatsAppLinkRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const linkId = LINK.exec(path)?.[1];
    const numberId = SETUP.exec(path)?.[1];
    const oneNumber = NUMBER.exec(path)?.[1];
    if (path !== LINKS && path !== NUMBERS && linkId === undefined && numberId === undefined && oneNumber === undefined) return PASS;
    res.setHeader("cache-control", "no-store");
    const refuse = (status: number, error: string, code: string) => {
      req.resume();
      return void json(res, status, { error, code });
    };
    const refused = ownerRefusal(gate, auth);
    if (refused) return refuse(refused.status, refused.error, refused.code);
    const noLink = () => refuse(404, "This link has ended. Start again.", "no_link");
    const notRunning = () => refuse(409, "WhatsApp is not running.", "not_running");

    if (linkId !== undefined) {
      if (method === "GET") {
        const link = host.links()?.read(person(auth), linkId);
        return link ? void json(res, 200, link) : noLink();
      }
      if (method !== "DELETE") return refuse(405, "method not allowed", "bad_method");
      if (!host.links()?.cancel(person(auth), linkId)) return noLink();
      req.resume();
      return void json(res, 200, { ok: true });
    }

    const noNumber = () => refuse(404, "No such number.", "no_number");
    if (path === NUMBERS) {
      if (method !== "GET") return refuse(405, "method not allowed", "bad_method");
      const numbers = host.numbers();
      return numbers ? void json(res, 200, { numbers: numbers.list() }) : notRunning();
    }
    if (oneNumber !== undefined && method === "DELETE") {
      const numbers = host.numbers();
      if (!numbers) return notRunning();
      const result = numbers.remove(oneNumber);
      if (result === "no_number") return noNumber();
      if (result === "failed") return refuse(500, "The number could not be removed. Try again.", "failed");
      req.resume();
      record(auth, { category: "engine", action: "whatsapp.remove", target: { kind: "app", name: "WhatsApp" } });
      return void json(res, 200, { ok: true });
    }

    if (method !== (oneNumber !== undefined ? "PATCH" : numberId === undefined ? "POST" : "PUT")) return refuse(405, "method not allowed", "bad_method");
    // A page of another origin cannot send this type without asking first.
    const contentType = String(req.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
    if (contentType !== "application/json") return refuse(415, "content-type must be application/json", "bad_type");
    const body: unknown = await readBody(req, 4_096);
    const links = host.links(), numbers = host.numbers();
    if (!links || !numbers) return notRunning();

    if (oneNumber !== undefined) {
      const renamed = renameBody.safeParse(body);
      if (!renamed.success) return refuse(400, "This cannot be saved.", "bad_body");
      return numbers.rename(oneNumber, renamed.data.name) === "saved" ? void json(res, 200, { ok: true }) : noNumber();
    }

    if (numberId !== undefined) {
      const setup = setupBody.safeParse(body);
      if (!setup.success) return refuse(400, "This cannot be saved.", "bad_body");
      const result = links.setUp(numberId, setup.data);
      if (result === "saved") return void json(res, 200, { ok: true });
      return refuse(SETUP_REFUSED[result].status, SETUP_REFUSED[result].error, result);
    }

    const parsed = startBody.safeParse(body);
    if (!parsed.success) return refuse(400, "Choose a QR code or a code.", "bad_body");
    const phone = parsed.data.method === "code" ? normalizeLinkPhone(parsed.data.phone) : null;
    if (parsed.data.method === "code" && phone === null) return refuse(400, "Enter the number with its country code.", "bad_phone");
    const number = parsed.data.number === undefined ? {} : { number: parsed.data.number };
    const started = links.start(person(auth), phone === null ? { method: "qr", ...number } : { method: "code", phone, ...number }, () =>
      record(auth, { category: "engine", action: "whatsapp.link", target: { kind: "app", name: "WhatsApp" } }));
    if (started === "busy") return refuse(409, "Other numbers are being linked now. Try again in a few minutes.", "busy");
    if (started === "no_number") return noNumber();
    if (started === "not_signed_out") return refuse(409, "This number is linked already.", "not_signed_out");
    if (started === "failed") return refuse(500, "The number could not be linked. Try again.", "failed");
    return void json(res, 201, started);
  };
}

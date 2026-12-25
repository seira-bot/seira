// Links a WhatsApp number: POST links starts it, GET links/:id gives the current code and the status, DELETE links/:id
// cancels it, and PUT numbers/:id/setup saves the name and who handles the number. GET numbers lists the numbers, PATCH
// numbers/:id changes its name, when bots answer in groups or how many chats a bot may start, POST numbers/:id/holders adds,
// changes or removes a bot or a department, POST numbers/:id/rules adds, changes, moves or removes a rule of who answers
// first, GET numbers/:id/connection says when it was last connected and what the chats take on the disk, and DELETE
// numbers/:id removes it with its chats and signs its device out, and DELETE numbers/:id/media clears the downloaded
// files.
// Security invariants: a QR code and a pairing code give access to the person's WhatsApp account. Only the owner of this
// server gets here, a code goes only to the person who started that link, every other request for it gets the same answer
// as a link that does not exist, no answer may be cached, and no error text or Activity row holds a code or a phone number.
import { z } from "zod";

import { normalizeLinkPhone } from "../../shared/whatsapp-link.ts";
import { WHATSAPP_MAX_CHOSEN, WHATSAPP_MAX_DAILY_LIMIT, WHATSAPP_MAX_RULE_CHATS, WHATSAPP_MAX_RULE_NAME_CHARS, WHATSAPP_MAX_RULE_NAMES, whatsappRuleNames } from "../../shared/whatsapp-number-settings.ts";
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
  host: Pick<WhatsAppHost, "links" | "numbers" | "settings" | "connection" | "clearMedia">;
  record(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
}

const LINKS = "/api/whatsapp/links";
const LINK = /^\/api\/whatsapp\/links\/([A-Za-z0-9_-]{1,64})$/u;
const NUMBERS = "/api/whatsapp/numbers";
const NUMBER = /^\/api\/whatsapp\/numbers\/([A-Za-z0-9_-]{1,64})$/u;
const SETUP = /^\/api\/whatsapp\/numbers\/([A-Za-z0-9_-]{1,64})\/setup$/u;
const HOLDERS = /^\/api\/whatsapp\/numbers\/([A-Za-z0-9_-]{1,64})\/holders$/u;
const RULES = /^\/api\/whatsapp\/numbers\/([A-Za-z0-9_-]{1,64})\/rules$/u;
const CONNECTION = /^\/api\/whatsapp\/numbers\/([A-Za-z0-9_-]{1,64})\/connection$/u;
const MEDIA = /^\/api\/whatsapp\/numbers\/([A-Za-z0-9_-]{1,64})\/media$/u;

const linkAgain = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u).optional();
const startBody = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("qr"), number: linkAgain }),
  z.strictObject({ method: z.literal("code"), phone: z.string().max(40), number: linkAgain }),
]);
const changeBody = z.strictObject({
  name: z.string().trim().min(1).max(60).optional(),
  groups: z.enum(["mentioned", "never", "always"]).optional(),
  dailyLimit: z.number().int().min(0).max(WHATSAPP_MAX_DAILY_LIMIT).optional(),
}).refine((change) => Object.values(change).some((value) => value !== undefined));

const scope = z.enum(["all", "new", "chosen"]);
const holderId = z.string().min(1).max(200);
const setupBody = z.strictObject({
  name: z.string().trim().min(1).max(60).optional(),
  holder: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("bot"), id: holderId, scope }),
    z.strictObject({ kind: z.literal("department"), id: holderId, scope, pick: z.enum(["free", "turns"]) }),
  ]).nullable(),
});

const chatIdText = z.string().regex(/^c_[0-9a-f]{20}$/u);
const holderSettings = {
  action: z.enum(["add", "change"]),
  id: holderId,
  role: z.enum(["answers", "send", "read"]),
  scope,
  chats: z.array(chatIdText).max(WHATSAPP_MAX_CHOSEN).optional(),
};
const holderBody = z.union([
  z.strictObject({ action: z.literal("remove"), kind: z.enum(["bot", "department"]), id: holderId }),
  z.strictObject({ ...holderSettings, kind: z.literal("bot") }),
  z.strictObject({ ...holderSettings, kind: z.literal("department"), pick: z.enum(["free", "turns"]) }),
]).refine((change) => change.action === "remove" || (change.scope === "chosen") === (change.chats !== undefined));

const ruleId = z.string().regex(/^r_[0-9a-f]{20}$/u);
const ruleChats = { holder: holderId, chats: z.array(chatIdText).min(1).max(WHATSAPP_MAX_RULE_CHATS) };
const ruleMentions = { holder: holderId, mentions: z.array(z.string().max(WHATSAPP_MAX_RULE_NAME_CHARS)).max(WHATSAPP_MAX_RULE_NAMES).refine((names) => whatsappRuleNames(names).length > 0) };
const newRule = { action: z.literal("add") }, changedRule = { action: z.literal("change"), rule: ruleId };
const ruleBody = z.union([
  z.strictObject({ ...newRule, ...ruleChats }),
  z.strictObject({ ...newRule, ...ruleMentions }),
  z.strictObject({ ...changedRule, ...ruleChats }),
  z.strictObject({ ...changedRule, ...ruleMentions }),
  z.strictObject({ action: z.literal("move"), rule: ruleId, before: ruleId.nullable() }),
  z.strictObject({ action: z.literal("remove"), rule: ruleId }),
]);

const RULE_REFUSED = {
  no_number: { status: 404, error: "No such number." },
  no_holder: { status: 409, error: "This bot or department cannot answer chats of this number now." },
  taken: { status: 409, error: "This rule is there already." },
  gone: { status: 409, error: "This rule was changed or removed." },
  no_chat: { status: 409, error: "One of these chats is not there any more. Choose the chats again." },
  full: { status: 409, error: "This number has the most rules that it can have." },
} as const;

const HOLDER_REFUSED = {
  no_number: { status: 404, error: "No such number." },
  no_holder: { status: 409, error: "This bot or department is not there any more." },
  taken: { status: 409, error: "It handles this number already." },
  gone: { status: 409, error: "It does not handle this number any more." },
  no_chat: { status: 409, error: "One of these chats is not there any more. Choose the chats again." },
} as const;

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
    const holdersOf = HOLDERS.exec(path)?.[1];
    const rulesOf = RULES.exec(path)?.[1];
    const connectionOf = CONNECTION.exec(path)?.[1];
    const mediaOf = MEDIA.exec(path)?.[1];
    if (path !== LINKS && path !== NUMBERS && mediaOf === undefined && holdersOf === undefined && rulesOf === undefined && connectionOf === undefined && linkId === undefined && numberId === undefined && oneNumber === undefined) return PASS;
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
    if (connectionOf !== undefined) {
      if (method !== "GET") return refuse(405, "method not allowed", "bad_method");
      const details = host.connection(connectionOf);
      return details === "not_running" ? notRunning() : details === "no_number" ? noNumber() : void json(res, 200, details);
    }
    if (mediaOf !== undefined) {
      if (method !== "DELETE") return refuse(405, "method not allowed", "bad_method");
      const result = host.clearMedia(mediaOf);
      if (result === "not_running") return notRunning();
      if (result === "no_number") return noNumber();
      if (result === "failed") return refuse(500, "The downloaded files could not be cleared. Try again.", "failed");
      req.resume();
      return void json(res, 200, { ok: true });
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
    const body: unknown = await readBody(req, holdersOf === undefined && rulesOf === undefined ? 4_096 : 65_536);
    const links = host.links(), settings = host.settings();
    if (!links || !settings) return notRunning();

    if (holdersOf !== undefined) {
      const change = holderBody.safeParse(body);
      if (!change.success) return refuse(400, "This cannot be saved.", "bad_body");
      const result = settings.holder(holdersOf, change.data);
      if (result !== "saved") return refuse(HOLDER_REFUSED[result].status, HOLDER_REFUSED[result].error, result);
      record(auth, { category: "engine", action: "whatsapp.holders", target: { kind: "app", name: "WhatsApp" } });
      return void json(res, 200, { ok: true });
    }

    if (rulesOf !== undefined) {
      const change = ruleBody.safeParse(body);
      if (!change.success) return refuse(400, "This cannot be saved.", "bad_body");
      const result = settings.rule(rulesOf, change.data);
      if (result !== "saved") return refuse(RULE_REFUSED[result].status, RULE_REFUSED[result].error, result);
      record(auth, { category: "engine", action: "whatsapp.rules", target: { kind: "app", name: "WhatsApp" } });
      return void json(res, 200, { ok: true });
    }

    if (oneNumber !== undefined) {
      const change = changeBody.safeParse(body);
      if (!change.success) return refuse(400, "This cannot be saved.", "bad_body");
      if (settings.change(oneNumber, change.data) !== "saved") return noNumber();
      // A new name changes nothing that a bot does.
      if (change.data.groups !== undefined || change.data.dailyLimit !== undefined) record(auth, { category: "engine", action: "whatsapp.number", target: { kind: "app", name: "WhatsApp" } });
      return void json(res, 200, { ok: true });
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

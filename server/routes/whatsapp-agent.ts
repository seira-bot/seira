// A bot's WhatsApp agent: GET shows its state, PUT saves the key, POST test/check/restore, DELETE disconnects.
// Security invariants: no answer and no Activity row holds the key, its tail, the person's id or the offset; admin
// scope to read or disconnect, the server's owner to connect, test, check or restore; the key is checked before
// anything is saved.
import { randomBytes } from "node:crypto";

import { z } from "zod";

import type { AdminActionRow } from "../admin-activity.ts";
import type { RequestAuth } from "../request-auth.ts";
import { WaAgentError, waAgentFailureCode } from "../whatsapp-agent/client.ts";
import { keyTail, WHATSAPP_AGENT_UNDO_MS } from "../whatsapp-agent/store.ts";
import type { WhatsAppAgentStore } from "../whatsapp-agent/store.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface WhatsAppAgentRouteDeps {
  /** The preview gate. Off: every path answers as if it did not exist. */
  enabled(): boolean;
  /** A server only one person uses. */
  available(): boolean;
  /** The request comes from that one person. */
  owner(auth: RequestAuth): boolean;
  bot(botId: string): { id: string; name: string } | null | undefined;
  store: Pick<WhatsAppAgentStore, "get" | "put" | "patch" | "remove" | "removeForUndo" | "restore" | "canUndo">;
  /** One poll with no wait, made with this key. Throws a WaAgentError. */
  probe(key: string): Promise<{ nextOffset: string | null }>;
  now(): number;
  /** Starts the bot's poller. */
  begin(botId: string): void;
  /** Stops the bot's poller and everything it holds. */
  halt(botId: string): Promise<void>;
  /** Wakes the poller, or starts a stopped one again. */
  check(botId: string): void;
  /** Sends the test line to the person. Throws a WaAgentError. */
  sendTest(botId: string): Promise<void>;
  record(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
}

const PATH = /^\/api\/bots\/([\w-]+)\/whatsapp-agent(\/test|\/check|\/restore)?$/u;
export const WHATSAPP_AGENT_REFUSAL = "WhatsApp works on a Seira only you use. Connect it from your own Seira on your computer.";
const OWNER_ONLY = "Only the owner of this Seira can change WhatsApp.";

const KEY_WORDS: Record<string, string> = {
  key_rejected: "WhatsApp did not accept this key. Make a new key in WhatsApp and paste it here.",
  used_elsewhere: "This key is already in use somewhere else. Make a new key in WhatsApp and paste it here.",
  unreachable: "Seira could not reach WhatsApp. Check the connection and try again.",
  not_creator: "WhatsApp did not accept the message. Send a message to the agent in WhatsApp first, then try again.",
  rate_limited: "WhatsApp is busy. Try again in a minute.",
  uncertain: "WhatsApp did not confirm the message. Look in WhatsApp before you try again.",
};
const wordsFor = (code: string): string => KEY_WORDS[code] ?? "WhatsApp could not send the message.";
const dayOf = (at: number): string => {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};
/**
 * `keepConversation`: the owner chose to go on with the bot's last WhatsApp conversation. It goes on only when the
 * person who writes first with the new key is the person of that conversation; anyone else starts a new one.
 */
const keyBody = z.object({ key: z.string(), keepConversation: z.boolean().optional() });

export function createWhatsAppAgentRoutes(deps: WhatsAppAgentRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const match = PATH.exec(path);
    if (!match) return PASS;
    if (!deps.enabled()) return void json(res, 404, { error: "Not found.", code: "not_available" });
    if (!auth.scopes.includes("admin")) return void json(res, 403, { error: "Only an admin can change WhatsApp.", code: "forbidden" });
    const botId = match[1]!;
    const action = match[2] ?? "";
    const bot = deps.bot(botId);
    if (!bot) return void json(res, 404, { error: "No such bot." });

    const body = () => {
      const record = deps.store.get(botId);
      const available = deps.available();
      return {
        available,
        ...(available ? {} : { refusal: WHATSAPP_AGENT_REFUSAL }),
        state: record?.state ?? "not_set_up",
        ...(record ? { keyTail: record.keyTail } : {}),
        ...(record?.lastMessageAt !== undefined ? { lastMessageAt: record.lastMessageAt } : {}),
        messagesToday: record && record.countDay === dayOf(deps.now()) ? record.count : 0,
        canUndo: deps.store.canUndo(botId),
      };
    };
    const target = { kind: "bot", id: bot.id, name: bot.name };
    const notHere = () => void json(res, 403, { error: WHATSAPP_AGENT_REFUSAL, code: "not_available_here" });
    /** A reason to refuse a change that only the owner may make, or null. */
    const refused = (): (() => void) | null => (!deps.available() ? notHere : !deps.owner(auth) ? () => void json(res, 403, { error: OWNER_ONLY, code: "forbidden" }) : null);

    if (action === "" && method === "GET") return void json(res, 200, body());

    if (action === "" && method === "PUT") {
      const refusal = refused();
      if (refusal) return refusal();
      const parsed = keyBody.safeParse(await readBody(req, 16_384).catch(() => null));
      const key = parsed.success ? parsed.data.key.trim() : "";
      const keep = parsed.success && parsed.data.keepConversation === true;
      if (key.length < 8 || key.length > 4_096 || /\s/u.test(key)) {
        return void json(res, 400, { error: "Paste the key from WhatsApp. It has no spaces.", code: "bad_key" });
      }
      let nextOffset: string | null;
      try {
        ({ nextOffset } = await deps.probe(key));
      } catch (error) {
        const code = error instanceof WaAgentError && (error.kind === "key_rejected" || error.kind === "used_elsewhere") ? error.kind : "unreachable";
        return void json(res, 422, { error: wordsFor(code), code, errorCode: waAgentFailureCode(code) });
      }
      const previous = deps.store.get(botId);
      await deps.halt(botId);
      deps.store.remove(botId);
      deps.store.put({
        botId, key, keyTail: keyTail(key), connection: randomBytes(16).toString("hex"), state: "waiting_first_message", count: 0, connectedAt: deps.now(),
        ...(nextOffset !== null ? { offset: nextOffset } : {}),
        ...(keep && previous?.threadId && previous.threadCreatorId ? { threadId: previous.threadId, threadCreatorId: previous.threadCreatorId } : {}),
      });
      deps.begin(botId);
      deps.record(auth, { category: "bot", action: "bot.whatsapp.connect", target });
      return void json(res, 200, body());
    }

    if (action === "/test" && method === "POST") {
      const refusal = refused();
      if (refusal) return refusal();
      if (!deps.store.get(botId)?.creatorId) {
        return void json(res, 409, { error: "Send a message to the agent in WhatsApp first, then try again.", code: "not_connected" });
      }
      try {
        await deps.sendTest(botId);
      } catch (error) {
        const code = error instanceof WaAgentError ? error.kind : "unreachable";
        return void json(res, 422, { error: wordsFor(code), code, errorCode: waAgentFailureCode(code) });
      }
      return void json(res, 200, { sent: true });
    }

    if (action === "/check" && method === "POST") {
      const refusal = refused();
      if (refusal) return refusal();
      if (deps.store.get(botId)) deps.check(botId);
      return void json(res, 200, body());
    }

    if (action === "" && method === "DELETE") {
      if (!deps.store.get(botId)) return void json(res, 404, { error: "WhatsApp is not set up for this bot.", code: "not_set_up" });
      await deps.halt(botId);
      deps.store.removeForUndo(botId);
      deps.record(auth, { category: "bot", action: "bot.whatsapp.remove", target });
      return void json(res, 200, { removed: true, undoMs: WHATSAPP_AGENT_UNDO_MS });
    }

    if (action === "/restore" && method === "POST") {
      const refusal = refused();
      if (refusal) return refusal();
      if (!deps.store.restore(botId)) return void json(res, 410, { error: "It is too late to undo. Connect WhatsApp again.", code: "undo_expired" });
      deps.begin(botId);
      deps.record(auth, { category: "bot", action: "bot.whatsapp.restore", target });
      return void json(res, 200, body());
    }

    return PASS;
  };
}

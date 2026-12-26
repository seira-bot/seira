import { z } from "zod";

import { atLeast } from "../../shared/bot-access.ts";
import type { GuestEditing, GuestRefusal } from "../../shared/document-guests.ts";
import { DOCUMENT_LIMITS as L } from "../../shared/document.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { GuestSessions } from "../documents/guest-sessions.ts";
import type { DocumentStore } from "../documents/store.ts";
import { rawBodyRefusal } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

const ROUTE = /^\/api\/documents\/(doc_[0-9a-z]{16})\/guests(\/allow)?$/;
/** Holds the allowed texts, which are parts of one document. */
const BODY_BYTES = 2_000_000;
const texts = z.array(z.string().min(1)).max(2_000);
const startBody = z.object({ seq: z.number().int().min(0), allow: texts.optional() }).strict();
const allowBody = z.object({ allow: texts.min(1) }).strict();

const REFUSED: Record<GuestRefusal, { status: number; error: string }> = {
  unavailable: { status: 503, error: "Editing by guests isn't available here." },
  document_not_found: { status: 404, error: "This document does not exist." },
  guest_limit: { status: 409, error: `${L.guestDocuments} documents are open for editing already. Stop one of them first.` },
  document_changed: { status: 409, error: "The document changed. Look at it again, then let people edit." },
  cancelled: { status: 409, error: "Editing was not turned on." },
  check_failed: { status: 503, error: "The document could not be checked for passwords and keys." },
  secrets: { status: 409, error: "The document holds what looks like a password or key." },
  stop_unsaved: { status: 500, error: "Editing is off, but that could not be saved. Try again." },
};

export interface DocumentGuestRoutesDeps {
  guests: Pick<GuestSessions, "start" | "allow" | "stop" | "status" | "starting">;
  store: Pick<DocumentStore, "summary">;
  visible(auth: RequestAuth): VisibleSet;
  threadBots(threadId: string): readonly string[];
  /** The conversation is a chat with one bot, and no room, and it is not in the Trash. */
  chatOfOne(threadId: string): boolean;
  /** Security: the request comes from a person who is an admin now. Asked again after each wait. */
  person(auth: RequestAuth): boolean;
  /** The channel's own credential, or null while there is none. */
  credential(): string | null;
  team: boolean;
  /** Tells the open windows to read this again. */
  news(documentId: string): void;
}

/** The person's side of editing by guests: whether it is on, on, off, and which texts guests may see. No bot has a tool for it. */
export function createDocumentGuestRoutes(deps: DocumentGuestRoutesDeps): RouteHandler {
  const { guests, store } = deps;
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const match = ROUTE.exec(path);
    if (!match) return PASS;
    const documentId = match[1]!, allowing = match[2] !== undefined;
    res.setHeader("cache-control", "no-store");
    const refuse = (code: GuestRefusal, more: object = {}) => json(res, REFUSED[code].status, { error: REFUSED[code].error, code, ...more });
    /** Null while this person may, also after a wait. */
    const refusal = (): (() => void) | null => {
      const threadId = store.summary(documentId)?.threadId, seen = deps.visible(auth);
      const levels = threadId !== undefined && seen.thread(threadId) ? deps.threadBots(threadId).map((botId) => seen.level(botId)) : [];
      if (!levels.length || levels.includes("none")) return () => refuse("document_not_found");
      const ended = rawBodyRefusal(req, { threadId: threadId! });
      if (ended) return () => json(res, ended.status, { error: ended.error });
      if (!deps.person(auth) || !levels.every((level) => atLeast(level, "chat"))) {
        return () => json(res, 403, { error: "Only an admin who is signed in and can write in this chat can let people edit.", code: "forbidden" });
      }
      return null;
    };
    const offered = () => {
      const threadId = store.summary(documentId)?.threadId;
      return threadId !== undefined && deps.chatOfOne(threadId) && deps.credential() !== null;
    };
    const answer = () => json(res, 200, { offered: offered(), team: deps.team, checking: guests.starting(documentId), status: guests.status(documentId) } satisfies GuestEditing);

    const early = refusal();
    if (early) return early();
    if (method === "GET" && !allowing) return answer();
    if (method === "DELETE" && !allowing) {
      try {
        guests.stop(documentId);
      } catch {
        return refuse("stop_unsaved");
      } finally {
        deps.news(documentId);
      }
      return answer();
    }
    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    const raw = await readBody(req, BODY_BYTES), late = refusal();
    if (late) return late();
    if (allowing) {
      const body = allowBody.safeParse(raw);
      if (!body.success) return json(res, 400, { error: "Send allow, the texts that guests may see." });
      guests.allow(documentId, body.data.allow);
      deps.news(documentId);
      return answer();
    }
    const body = startBody.safeParse(raw);
    if (!body.success) return json(res, 400, { error: "Send seq, the change you saw, and optionally allow." });
    if (!offered()) return refuse("unavailable");
    const { seq, allow } = body.data;
    const started = await guests.start(documentId, { seq, ...(allow ? { allow } : {}), may: () => refusal() === null && offered() });
    if (!started.ok) return started.code === "secrets" ? refuse("secrets", { found: started.found, more: started.more }) : refuse(started.code);
    deps.news(documentId);
    answer();
  };
}

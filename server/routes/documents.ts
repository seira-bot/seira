import { z } from "zod";

import { atLeast } from "../../shared/bot-access.ts";
import { DOCUMENT_LIMITS as L, documentMarkdown, type DocumentAuthor, type DocumentState, type DocumentSummary } from "../../shared/document.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { DocumentPictures } from "../documents/pictures.ts";
import { DocxTooBig, documentDocx } from "../documents/docx.ts";
import type { DocumentStore } from "../documents/store.ts";
import type { RequestAuth } from "../request-auth.ts";
import { readBytes } from "./read-bytes.ts";
import { PASS, type RouteHandler } from "./table.ts";

const BODY_BYTES = 2_000_000;
/** The Estates page lists the newest documents across conversations: this many are read, and this many of those the
 * person can see are sent. */
const RECENT_READ = 2_000;
const RECENT_SENT = 200;
const fileName = (title: string) => title.replace(/[^\w .-]+/g, "").trim().slice(0, 80) || "document";
const ROUTE = /^\/api\/documents(?:\/(?:writes\/([\w-]+)\/undo|(doc_[0-9a-z]{16})(?:\/(write|markdown|docx|pictures))?))?$/;

export interface DocumentRoutesDeps {
  store(): DocumentStore | null;
  visible(auth: RequestAuth): VisibleSet;
  /** The bots whose conversation this is: the bot of a chat, or every member of a room. Empty when the conversation is gone. */
  threadBots(threadId: string): readonly string[];
  /** The key that names this person in `by` fields. */
  person(auth: RequestAuth): string;
  /** The attachment store, for the pictures in documents. Without it no picture can be added. */
  pictures?: DocumentPictures;
  /** A document changed or went away: tell the open windows. */
  changed(input: { state: DocumentState } | { removed: DocumentSummary }): void;
  /** A person took a bot's change back: its chat card can show the outcome. */
  undone?(input: { writeId: string; threadId: string; restored: number; skipped: number }): void;
}

const createBody = z.object({ threadId: z.string().min(1).max(200), title: z.string().max(L.title * 4).optional() });
const writeBody = z.object({ seq: z.number().int().min(0), ops: z.array(z.unknown()).max(L.opsPerWrite * 10), title: z.string().max(L.title * 4).optional() });

/** The person's side of documents: list, open, create, edit, take a bot's change back, delete and download. A document is seen only by
 * someone who can see its conversation, and changed only by someone who may chat in it. */
export function createDocumentRoutes(deps: DocumentRoutesDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    const match = ROUTE.exec(path);
    if (!match) return PASS;
    const store = deps.store();
    if (!store) return json(res, 503, { error: "Documents are unavailable." });
    const visible = deps.visible(auth);
    const [, writeId, documentId, action] = match;
    const author: DocumentAuthor = { kind: "person", id: deps.person(auth) };
    const notFound = () => json(res, 404, { error: "This document does not exist.", code: "document_not_found" });
    const writeRefusal = (threadId: string): { status: number; body: unknown } | null => {
      const bots = deps.threadBots(threadId);
      const levels = bots.map((botId) => visible.level(botId));
      if (!bots.length || levels.includes("none")) return { status: 404, body: { error: "This conversation does not exist.", code: "document_not_found" } };
      if (!levels.every((level) => atLeast(level, "chat"))) return { status: 403, body: { error: "You can read this document, but you cannot change it.", code: "document_read_only" } };
      return null;
    };
    const allowWrite = (threadId: string): boolean => {
      const refused = writeRefusal(threadId);
      if (refused) json(res, refused.status, refused.body);
      return refused === null;
    };

    if (writeId) {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      const written = store.writtenDocument(writeId);
      if (!written || !visible.thread(written.threadId)) return notFound();
      if (!allowWrite(written.threadId)) return;
      const outcome = store.undo(writeId, author);
      if (!outcome.ok) {
        if (outcome.code === "document_not_found") return notFound();
        const error = outcome.code === "already_undone" ? "This change was already undone." : "The document has no room for what this change removed.";
        return json(res, 409, { error, code: outcome.code });
      }
      const { state, restored, skipped } = outcome;
      if (outcome.changed) deps.changed({ state });
      deps.undone?.({ writeId, threadId: written.threadId, restored, skipped });
      return json(res, 200, { restored, skipped, seq: state.seq });
    }

    if (!documentId) {
      if (method === "GET") {
        const threadId = url.searchParams.get("threadId");
        // Security: across conversations, a document is listed only when the person can see its conversation.
        if (!threadId && url.searchParams.get("recent") === "1") {
          return json(res, 200, { documents: store.recent(RECENT_READ).filter((summary) => visible.thread(summary.threadId)).slice(0, RECENT_SENT) });
        }
        if (!threadId) return json(res, 400, { error: "Say which conversation to list." });
        if (!visible.thread(threadId)) return json(res, 404, { error: "This conversation does not exist.", code: "document_not_found" });
        return json(res, 200, { documents: store.list(threadId) });
      }
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      const parsed = createBody.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "Say which conversation the document belongs to." });
      const { threadId, title } = parsed.data;
      if (!visible.thread(threadId)) return json(res, 404, { error: "This conversation does not exist.", code: "document_not_found" });
      if (!allowWrite(threadId)) return;
      const created = store.create({ threadId, title: title ?? "", creator: author });
      if (!created) return json(res, 409, { error: `This conversation already has ${L.perThread} documents.`, code: "document_limit" });
      deps.changed({ state: created });
      return json(res, 201, created);
    }

    const summary = store.summary(documentId);
    if (!summary || !visible.thread(summary.threadId)) return notFound();

    if (!action) {
      if (method === "GET") return json(res, 200, store.get(documentId));
      if (method !== "DELETE") return json(res, 405, { error: "method not allowed" });
      if (!allowWrite(summary.threadId)) return;
      if (store.remove(documentId)) deps.changed({ removed: summary });
      return json(res, 200, { ok: true });
    }

    if (action === "markdown") {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      const doc = store.get(documentId)!;
      res.writeHead(200, {
        "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff",
        "content-disposition": `attachment; filename="${fileName(doc.title)}.md"`,
      });
      res.end(documentMarkdown(doc));
      return;
    }

    if (action === "docx") {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      const doc = store.get(documentId)!;
      let file: Buffer;
      try {
        file = documentDocx(doc, { picture: (name, most) => deps.pictures?.read(name, most) ?? null });
      } catch (error) {
        if (error instanceof DocxTooBig) return json(res, 413, { error: error.message, code: "document_too_big" });
        throw error;
      }
      res.writeHead(200, {
        "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "cache-control": "no-store", "x-content-type-options": "nosniff",
        "content-disposition": `attachment; filename="${fileName(doc.title)}.docx"`,
      });
      res.end(file);
      return;
    }

    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    if (!allowWrite(summary.threadId)) return;

    if (action === "pictures") {
      if (!deps.pictures) return json(res, 503, { error: "Pictures are unavailable." });
      const bytes = await readBytes(req, L.pictureBytes);
      if (bytes === null) return json(res, 413, { error: "This picture is larger than 10 MB.", code: "document_picture_too_big" });
      let attachment: string;
      try {
        attachment = await deps.pictures.save(bytes, url.searchParams.get("uploadId") ?? undefined);
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 507) return json(res, 507, { error: "There is no room left for pictures.", code: "document_picture_full" });
        if (status === 400 || status === 409) return json(res, status, { error: (error as Error).message, code: "document_picture_type" });
        throw error;
      }
      if (!store.addPicture(documentId, attachment)) {
        deps.pictures.discard(summary.threadId, attachment);
        return notFound();
      }
      return json(res, 201, { attachment });
    }

    const parsed = writeBody.safeParse(await readBody(req, BODY_BYTES));
    if (!parsed.success) return json(res, 400, { error: "Send seq and ops.", code: "document_shape" });
    const pictures = deps.pictures?.forWrite(summary.threadId);
    const outcome = store.write(documentId, { ops: parsed.data.ops, author, base: parsed.data.seq, pictureOk: (name) => pictures?.allowed(name) === true, ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}) });
    if (!outcome.ok) {
      if (outcome.code === "document_not_found") return notFound();
      const error = outcome.refused.some((one) => one.code === "document_changed" || one.code === "bad_seq")
        ? "Someone else changed this document. It was loaded again." : "This change could not be saved. The document was loaded again.";
      return json(res, 409, { error, code: "document_refused", refused: outcome.refused, document: store.get(documentId) });
    }
    deps.changed({ state: outcome.state });
    // `added` names the new blocks in the order the ops made them, so the editor can put the caret in one.
    return json(res, 200, { ...outcome.state, added: outcome.added });
  };
}

import { z } from "zod";

import { atLeast } from "../../shared/bot-access.ts";
import { DOCUMENT_LIMITS as L, DOCUMENT_SAVE_KEY_PATTERN, documentMarkdown, type DocumentAuthor, type DocumentImported, type DocumentState, type DocumentSummary } from "../../shared/document.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { DocumentPictures } from "../documents/pictures.ts";
import { DocxTooBig, documentDocx } from "../documents/docx.ts";
import { readDocxFile } from "../documents/docx-job.ts";
import { DOCX_BYTES, DocxRefused, type DocxContent } from "../documents/docx-read.ts";
import type { DocumentStore } from "../documents/store.ts";
import { rawBodyRefusal } from "../harness/http.ts";
import { PRINT_CSP, printPage } from "../pages/copy-page.ts";
import type { RequestAuth } from "../request-auth.ts";
import { readBytes } from "./read-bytes.ts";
import { PASS, type RouteHandler } from "./table.ts";

const BODY_BYTES = 2_000_000;
/** The Estates page lists the newest documents across conversations: this many are read, and this many of those the
 * person can see are sent. */
const RECENT_READ = 2_000;
const RECENT_SENT = 200;
const fileName = (title: string) => title.replace(/[^\w .-]+/g, "").trim().slice(0, 80) || "document";
const NO_THREAD = { error: "This conversation does not exist.", code: "document_not_found" };
const THREAD_FULL = { error: `This conversation already has ${L.perThread} documents.`, code: "document_limit" };
const IMPORT_ROUTE = "/api/documents/import";
const DOCX_TYPES: ReadonlySet<string> = new Set(["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/octet-stream"]);
const UPLOAD_TOO_BIG = { error: `This Word file is larger than ${DOCX_BYTES / 1_000_000} MB.`, code: "docx_upload_too_big" };
const ROUTE = /^\/api\/documents(?:\/(?:writes\/([\w-]+)\/undo|(doc_[0-9a-z]{16})(?:\/(write|markdown|docx|print|pictures))?))?$/;

export interface DocumentRoutesDeps {
  store(): DocumentStore | null;
  visible(auth: RequestAuth): VisibleSet;
  /** The bots whose conversation this is: the bot of a chat, or every member of a room. Empty when the conversation is gone. */
  threadBots(threadId: string): readonly string[];
  /** The key that names this person in `by` fields. */
  person(auth: RequestAuth): string;
  /** The attachment store, for the pictures in documents. Without it no picture can be added. */
  pictures?: DocumentPictures;
  /** The language of the few words that a printed page adds to the document. */
  language?(): string | undefined;
  /** A document changed or went away: tell the open windows. */
  changed(input: { state: DocumentState } | { removed: DocumentSummary }): void;
  /** A person took a bot's change back: its chat card can show the outcome. */
  undone?(input: { writeId: string; threadId: string; restored: number; skipped: number }): void;
}

const createBody = z.object({ threadId: z.string().min(1).max(200), title: z.string().max(L.title * 4).optional() });
const writeBody = z.object({ seq: z.number().int().min(0), ops: z.array(z.unknown()).max(L.opsPerWrite * 10), title: z.string().max(L.title * 4).optional(), key: z.string().regex(DOCUMENT_SAVE_KEY_PATTERN).optional() });

/** The person's side of documents: list, open, create, make from a Word file, edit, take a bot's change back, delete and download. A document is seen only by
 * someone who can see its conversation, and changed only by someone who may chat in it. */
export function createDocumentRoutes(deps: DocumentRoutesDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    const match = ROUTE.exec(path);
    if (!match && path !== IMPORT_ROUTE) return PASS;
    const store = deps.store();
    if (!store) return json(res, 503, { error: "Documents are unavailable." });
    const visible = deps.visible(auth);
    const [, writeId, documentId, action] = match ?? [];
    const author: DocumentAuthor = { kind: "person", id: deps.person(auth) };
    const notFound = () => json(res, 404, { error: "This document does not exist.", code: "document_not_found" });
    const writeRefusal = (threadId: string): { status: number; body: unknown } | null => {
      const bots = deps.threadBots(threadId);
      const seen = deps.visible(auth);
      const levels = bots.map((botId) => seen.level(botId));
      if (!bots.length || levels.includes("none")) return { status: 404, body: NO_THREAD };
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

    if (path === IMPORT_ROUTE) {
      // An answer before the last byte would leave a sender that is still writing without it.
      const refuse = (status: number, body: unknown) => { req.resume(); return json(res, status, body); };
      if (method !== "POST") return refuse(405, { error: "method not allowed" });
      const threadId = url.searchParams.get("threadId") ?? "", name = url.searchParams.get("name") ?? "";
      if (!threadId || threadId.length > 200) return refuse(400, { error: "Say which conversation the document belongs to." });
      const closed = (): { status: number; body: unknown } | null => {
        if (!deps.visible(auth).thread(threadId)) return { status: 404, body: NO_THREAD };
        return writeRefusal(threadId) ?? (store.full(threadId) ? { status: 409, body: THREAD_FULL } : null);
      };
      const early = closed();
      if (early) return refuse(early.status, early.body);
      const type = String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
      if (!DOCX_TYPES.has(type)) return refuse(415, { error: "Send the Word file itself as the request body.", code: "docx_type" });
      if (Number(req.headers["content-length"] ?? 0) > DOCX_BYTES) return refuse(413, UPLOAD_TOO_BIG);
      const bytes = await readBytes(req, DOCX_BYTES);
      if (!bytes) return json(res, 413, UPLOAD_TOO_BIG);
      let content: DocxContent;
      try {
        if (/\.docm$/i.test(name)) throw new DocxRefused("docx_macros");
        content = await readDocxFile(bytes);
      } catch (error) {
        if (error instanceof DocxRefused) return json(res, error.status, { error: error.message, code: error.code });
        throw error;
      }
      // Security: the upload took time, so the session and the conversation are checked again before anything is kept.
      const ended = rawBodyRefusal(req, { threadId });
      if (ended) return json(res, ended.status, { error: ended.error });
      const late = closed();
      if (late) return json(res, late.status, late.body);
      const made = store.createWith({ threadId, title: content.title || name.slice(0, 1_000).replace(/\.[a-z]{1,5}$/i, ""), creator: author, blocks: content.blocks });
      if (!made.ok) {
        if (made.code === "document_limit") return json(res, 409, THREAD_FULL);
        if (made.refused.some((one) => one.code !== "too_big")) throw new Error(`An imported block was refused: ${made.refused[0]!.message}`);
        const refused = new DocxRefused("document_too_big");
        return json(res, refused.status, { error: refused.message, code: refused.code });
      }
      deps.changed({ state: made.state });
      return json(res, 201, { ...made.state, dropped: content.dropped } satisfies DocumentImported);
    }

    if (!documentId) {
      if (method === "GET") {
        const threadId = url.searchParams.get("threadId");
        // Security: across conversations, a document is listed only when the person can see its conversation.
        if (!threadId && url.searchParams.get("recent") === "1") {
          return json(res, 200, { documents: store.recent(RECENT_READ).filter((summary) => visible.thread(summary.threadId)).slice(0, RECENT_SENT) });
        }
        if (!threadId) return json(res, 400, { error: "Say which conversation to list." });
        if (!visible.thread(threadId)) return json(res, 404, NO_THREAD);
        return json(res, 200, { documents: store.list(threadId) });
      }
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      const parsed = createBody.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "Say which conversation the document belongs to." });
      const { threadId, title } = parsed.data;
      if (!visible.thread(threadId)) return json(res, 404, NO_THREAD);
      if (!allowWrite(threadId)) return;
      const created = store.create({ threadId, title: title ?? "", creator: author });
      if (!created) return json(res, 409, THREAD_FULL);
      deps.changed({ state: created });
      return json(res, 201, created);
    }

    const summary = store.summary(documentId);
    if (!summary || !visible.thread(summary.threadId)) return notFound();

    if (!action) {
      if (method === "GET") return json(res, 200, store.get(documentId, author));
      if (method !== "DELETE") return json(res, 405, { error: "method not allowed" });
      if (!allowWrite(summary.threadId)) return;
      const untouched = url.searchParams.get("untouched") === "1";
      const removed = store.remove(documentId, { untouched });
      if (removed) deps.changed({ removed: summary });
      return json(res, 200, { ok: true, ...(untouched ? { removed } : {}) });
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

    if (action === "print") {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      const page = printPage(store.get(documentId)!, deps.language?.(), (name, most) => deps.pictures?.read(name, most) ?? null);
      // Security: opened by its address, the page has no origin of its own and still runs nothing.
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
        "content-security-policy": `sandbox; ${PRINT_CSP}; frame-ancestors 'none'`,
      });
      res.end(page);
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
    const outcome = store.write(documentId, { ops: parsed.data.ops, author, base: parsed.data.seq, pictureOk: (name) => pictures?.allowed(name) === true, ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}), ...(parsed.data.key ? { key: parsed.data.key } : {}) });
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

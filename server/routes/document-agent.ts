import { z } from "zod";

import { DOCUMENT_ID_PATTERN, DOCUMENT_LIMITS as L, documentOutline, type DocumentState, type DocumentSummary } from "../../shared/document.ts";
import type { InternalTriggerContext } from "../app-trigger-host.ts";
import type { DocumentStore } from "../documents/store.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

export const DOCUMENT_AGENT_ROUTE = "/api/internal/document";
const GUEST_REFUSAL = "Only the Cloud's owner can change documents. Answer in the chat instead, or tell them to ask the owner.";
const NOT_FOUND = "This document does not exist in this conversation. Call document action=list to see them.";
const BODY_BYTES = 2_000_000;

export interface DocumentAgentDeps {
  store(): DocumentStore | null;
  /** A document changed: tell the open windows and show it in the chat. */
  changed(input: { state: DocumentState; from: InternalTriggerContext["from"]; writeId?: string; added: number; changed: number; removed: number; created?: boolean }): void;
}

const body = z.object({
  action: z.enum(["list", "create", "read", "write"]),
  documentId: z.string().regex(DOCUMENT_ID_PATTERN).optional(),
  title: z.string().max(L.title * 4).optional(),
  seq: z.number().int().min(0).optional(),
  ids: z.array(z.string().max(12)).max(L.readBlocks).optional(),
  cursor: z.number().int().min(0).optional(),
  ops: z.array(z.unknown()).max(L.opsPerWrite).optional(),
}).passthrough();

const brief = (summary: DocumentSummary) => ({ id: summary.id, title: summary.title, seq: summary.seq, blocks: summary.blockCount });
const listed = (summary: DocumentSummary) => ({ id: summary.id, title: summary.title, blocks: summary.blockCount });

/** The `document` tool's route. A bot reads and writes only the documents of the conversation its turn runs in. */
export function createDocumentAgentRoutes(deps: DocumentAgentDeps): (context: InternalTriggerContext) => RouteHandler {
  return (context) => async ({ req, res, path, method, json, readBody }: RouteContext) => {
    if (path !== DOCUMENT_AGENT_ROUTE || method !== "POST") return PASS;
    const store = deps.store();
    if (!store) return json(res, 503, { error: "Documents are unavailable." });
    if (!context.ownsThread(context.from.id, context.threadId)) return json(res, 403, { error: "source conversation does not belong to sender" });
    const parsed = body.safeParse(await readBody(req, BODY_BYTES));
    if (!parsed.success) return json(res, 400, { error: "Send an action (list, create, read or write) and a valid document_id.", code: "document_shape" });
    const input = parsed.data, bot = context.from, author = { kind: "bot", id: bot.id } as const;

    // Security: a list shows no seq. A seq comes only with content the bot read or wrote, so it can't skip a person's edit.
    if (input.action === "list") return json(res, 200, { documents: store.list(context.threadId).map(listed) });
    if (input.action !== "read") {
      if (context.guestDriven) return json(res, 403, { error: GUEST_REFUSAL, code: "document_read_only" });
      if (!context.canCommit()) return json(res, 401, { error: "The requesting turn ended before this change could be saved" });
    }

    if (input.action === "create") {
      const created = store.create({ threadId: context.threadId, title: input.title ?? "", creator: author });
      if (!created) return json(res, 409, { error: `This conversation already has ${L.perThread} documents. Write in one of them.`, code: "document_limit" });
      deps.changed({ state: created, from: bot, added: 0, changed: 0, removed: 0, created: true });
      return json(res, 201, { document: brief(created) });
    }

    // Security: a document id from another conversation answers as if it did not exist.
    const doc = input.documentId ? store.get(input.documentId) : null;
    if (!doc || doc.threadId !== context.threadId) return json(res, 404, { error: input.documentId ? NOT_FOUND : "Say which document with document_id.", code: "document_not_found" });

    // Security: only a read of the whole document gives its seq. A part (some ids, one page of many) gives each block's
    // own seq instead, so a write can't pass over a block the bot never read.
    if (input.action === "read") {
      const { seq: _seq, ...part } = brief(doc);
      if (input.ids?.length) return json(res, 200, { document: part, blocks: doc.blocks.filter((block) => input.ids!.includes(block.id)) });
      const from = input.cursor ?? 0, page = doc.blocks.slice(from, from + L.readBlocks);
      const whole = from === 0 && page.length === doc.blocks.length;
      const next = from + page.length < doc.blocks.length ? from + page.length : undefined;
      return json(res, 200, { document: whole ? brief(doc) : part, text: documentOutline(page, { seq: !whole }), ...(next !== undefined ? { cursor: next } : {}) });
    }

    if (input.seq === undefined && input.title !== undefined) return json(res, 400, { error: "Send seq from a read of the whole document to rename it.", code: "document_shape" });
    if (!input.ops?.length && input.title === undefined) return json(res, 400, { error: "Send ops: insert, update, delete or move steps.", code: "document_shape" });
    const outcome = store.write(doc.id, { ops: input.ops ?? [], author, base: input.seq ?? null, ...(input.title !== undefined ? { title: input.title } : {}) });
    if (!outcome.ok) {
      if (outcome.code === "document_not_found") return json(res, 404, { error: NOT_FOUND, code: outcome.code });
      return json(res, 409, { error: "Nothing was changed.", code: "document_refused", refused: outcome.refused });
    }
    deps.changed({ state: outcome.state, from: bot, ...(outcome.writeId ? { writeId: outcome.writeId } : {}), added: outcome.added.length, changed: outcome.changed.length, removed: outcome.removed.length });
    // Security: when someone else wrote after the bot's base, the answer keeps that base, so the next write is still
    // checked against the change the bot has not read.
    const { seq: _seq, ...written } = brief(outcome.state);
    const missed = outcome.seen !== null && outcome.seen < outcome.state.seq;
    return json(res, 200, { document: outcome.seen === null ? written : { ...written, seq: outcome.seen }, ...(missed ? { missed: true } : {}), added: outcome.added, changed: outcome.changed, removed: outcome.removed });
  };
}

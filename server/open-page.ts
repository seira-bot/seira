// The page the person has open in the chat's page pane while they type, so the bot knows which page "this" means.
// The title is the page's own word, so it reaches the model only inside a records block.
import { z } from "zod";

import { DOCUMENT_BLOCK_ID_PATTERN, DOCUMENT_ID_PATTERN, type DocumentSummary } from "../shared/document.ts";
import { SHEET_ID_PATTERN, SHEET_TAB_ID_PATTERN, type SheetSummary } from "../shared/sheet.ts";
import { outlineBoard } from "../shared/whiteboard-outline.ts";
import { WHITEBOARD_ID_PATTERN, WHITEBOARD_LIMITS, type WhiteboardViewRef } from "../shared/whiteboard.ts";
import { appRow } from "./chat-apps.ts";
import type { AgentCardStore } from "./chat-widgets.ts";
import type { WhiteboardHost } from "./host/whiteboard-host.ts";
import { clean, recordsBlock } from "./records-block.ts";

const appShape = z.object({
  appId: z.string().regex(/^[\w-]{1,128}$/),
  rev: z.number().int().min(0).max(1_000_000),
}).strict();

const whiteboardId = z.string().regex(WHITEBOARD_ID_PATTERN);
const boardShape = z.object({
  whiteboard: z.object({
    boardId: whiteboardId,
    page: whiteboardId,
    seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    selected: z.array(whiteboardId).max(WHITEBOARD_LIMITS.selectedIds).optional(),
  }).strict(),
}).strict();

const documentShape = z.object({
  document: z.object({ documentId: z.string().regex(DOCUMENT_ID_PATTERN), seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    selected: z.array(z.string().regex(DOCUMENT_BLOCK_ID_PATTERN)).max(WHITEBOARD_LIMITS.selectedIds).optional() }).strict(),
}).strict();

const sheetShape = z.object({
  sheet: z.object({ sheetId: z.string().regex(SHEET_ID_PATTERN), seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    selected: z.object({ tab: z.string().regex(SHEET_TAB_ID_PATTERN), range: z.string().regex(/^[A-Z]{1,3}[1-9]\d{0,5}(:[A-Z]{1,3}[1-9]\d{0,5})?$/) }).strict().optional() }).strict(),
}).strict();

export const OPEN_PAGE_BAD = "openPage must name a page in this conversation: { appId, rev }, { whiteboard: { boardId, page, seq, selected? } }, { document: { documentId, seq, selected? } } or { sheet: { sheetId, seq, selected?: { tab, range } } }.";
export interface OpenDocuments { summary(id: string): DocumentSummary | null }
export interface OpenSheets { summary(id: string): SheetSummary | null }

export type OpenWhiteboards = Pick<WhiteboardHost, "summary" | "board">;
type OpenPageStore = Pick<AgentCardStore, "messagesFor">;

const isWhiteboard = (value: unknown): boolean => typeof value === "object" && value !== null && "whiteboard" in value;
const isDocument = (value: unknown): boolean => typeof value === "object" && value !== null && "document" in value;
const isSheet = (value: unknown): boolean => typeof value === "object" && value !== null && "sheet" in value;

function sheetBlock(sheets: OpenSheets | null | undefined, threadId: string, value: unknown): string | null | false {
  const parsed = sheetShape.safeParse(value);
  if (!parsed.success) return false;
  const { sheetId, seq, selected } = parsed.data.sheet;
  const sheet = sheets?.summary(sheetId);
  if (!sheet || sheet.threadId !== threadId) return null;
  // Security: no seq here, as for a document. The bot gets one only with the cells it reads.
  const stale = sheet.seq === seq ? "" : " It changed after the person last looked.";
  return [
    `The person had your sheet open beside the chat while writing this message, so "this", "here" or "the sheet" most likely means it. Sheet id "${sheet.id}".${stale}${selected ? ` Selected cells: ${selected.range} on tab id "${selected.tab}"; "this" most likely means them.` : ""} Read it with the sheet tool before you change it.`,
    recordsBlock("the open sheet's title", [clean(sheet.title, 120)]),
  ].join("\n") + "\n\n";
}

function documentBlock(documents: OpenDocuments | null | undefined, threadId: string, value: unknown): string | null | false {
  const parsed = documentShape.safeParse(value);
  if (!parsed.success) return false;
  const { documentId, seq, selected } = parsed.data.document;
  const doc = documents?.summary(documentId);
  if (!doc || doc.threadId !== threadId) return null;
  // Security: no seq here. The bot gets one only with the content it reads, so its first write can't pass over an edit.
  const stale = doc.seq === seq ? "" : " It changed after the person last looked.";
  return [
    `The person had your document open beside the chat while writing this message, so "this", "here" or "the document" most likely means it. Document id "${doc.id}".${stale}${selected?.length ? ` Selected blocks: ${[...new Set(selected)].join(", ")}; "this" most likely means them.` : ""} Read it with the document tool before you change it.`,
    recordsBlock("the open document's title", [clean(doc.title, 120)]),
  ].join("\n") + "\n\n";
}

/** The whiteboard view a typed message carries, when the board is live and belongs to this conversation. */
export function openWhiteboardView(whiteboards: OpenWhiteboards | null | undefined, threadId: string, value: unknown): WhiteboardViewRef | null {
  const parsed = boardShape.safeParse(value);
  if (!parsed.success || !whiteboards) return null;
  const { boardId, page, seq, selected } = parsed.data.whiteboard;
  const summary = whiteboards.summary(boardId);
  if (!summary || summary.threadId !== threadId || !summary.pages.some((one) => one.id === page)) return null;
  return { boardId, page, seq, ...(selected?.length ? { selected: [...new Set(selected)] } : {}) };
}

function whiteboardBlock(whiteboards: OpenWhiteboards | null | undefined, threadId: string, value: unknown): string | null | false {
  const parsed = boardShape.safeParse(value);
  if (!parsed.success) return false;
  const view = openWhiteboardView(whiteboards, threadId, value);
  const board = view ? whiteboards?.board(view.boardId, view.page) : null;
  if (!view || !board) return null;
  const present = new Set(board.elements.map((el) => el.id));
  const selected = (view.selected ?? []).filter((id) => present.has(id));
  const pageName = board.pages.find((one) => one.id === view.page)?.name ?? "";
  const lines = [`Board "${clean(board.title, 120)}", page "${clean(pageName, 60)}".`];
  if (selected.length) {
    const chosen = new Set(selected);
    const outline = outlineBoard(board, board.elements.filter((el) => chosen.has(el.id)), { pageId: view.page, maxLines: selected.length + 1 });
    lines.push(...outline.text.split("\n").slice(1));
  }
  const stale = board.seq === view.seq ? "" : ` (the person saw ${view.seq}; read the board before you change what a person changed)`;
  return [
    `The person had your whiteboard open in a large view beside the chat while writing this message, so "this", "here" or "the board" most likely means it. Board id "${board.id}", page id "${view.page}", change number ${board.seq}${stale}.`
    + (selected.length ? ` Selected elements, newest last: ${selected.join(", ")}.` : " Nothing was selected.")
    + " To change it, call the whiteboard tool with this board_id.",
    recordsBlock("the open whiteboard's text", lines),
  ].join("\n") + "\n\n";
}

/** null when no page is open or it is gone; false when the value is malformed. */
export function openPageBlock(store: OpenPageStore, threadId: string, value: unknown, whiteboards?: OpenWhiteboards | null, documents?: OpenDocuments | null, sheets?: OpenSheets | null): string | null | false {
  if (value === undefined || value === null) return null;
  if (isSheet(value)) return sheetBlock(sheets, threadId, value);
  if (isWhiteboard(value)) return whiteboardBlock(whiteboards, threadId, value);
  if (isDocument(value)) return documentBlock(documents, threadId, value);
  const parsed = appShape.safeParse(value);
  if (!parsed.success) return false;
  const { appId, rev } = parsed.data;
  const row = appRow(store, threadId, appId);
  // A page deleted or replaced since the pane opened is no reason to refuse what the person typed.
  if (!row || row.app.source !== "html") return null;
  const current = (row.app.rev ?? 0) + 1;
  const viewing = Math.min(rev + 1, current);
  return [
    `The person had your page open in a large view beside the chat while writing this message, so "this" or "the page" most likely means it. Page app_id "${appId}" (now version ${current}); the person was looking at version ${viewing}. To change it, call show_html with that app_id.`,
    recordsBlock("the open page's title", [clean(row.app.title, 80)]),
  ].join("\n") + "\n\n";
}

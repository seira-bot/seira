import { z } from "zod";

import { atLeast } from "../../shared/bot-access.ts";
import { SHEET_LIMITS as L, type SheetAuthor, type SheetState, type SheetSummary } from "../../shared/sheet.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { ExportTooBig, sheetCsv, sheetXlsx } from "../sheets/export.ts";
import type { SheetStore } from "../sheets/store.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

const BODY_BYTES = 4_000_000;
/** The Estates page lists the newest sheets across conversations: this many are read, and this many of those the person
 * can see are sent. */
const RECENT_READ = 2_000;
const RECENT_SENT = 200;
const ROUTE = /^\/api\/sheets(?:\/(sht_[0-9a-z]{16})(?:\/(write|csv|xlsx))?)?$/;

export interface SheetRoutesDeps {
  store(): SheetStore | null;
  visible(auth: RequestAuth): VisibleSet;
  /** The bots whose conversation this is: the bot of a chat, or every member of a room. Empty when the conversation is gone. */
  threadBots(threadId: string): readonly string[];
  /** The key that names this person in `by` fields. */
  person(auth: RequestAuth): string;
  /** A sheet changed or went away: tell the open windows. */
  changed(input: { state: SheetState } | { removed: SheetSummary }): void;
}

const createBody = z.object({ threadId: z.string().min(1).max(200), title: z.string().max(L.title * 4).optional() });
const writeBody = z.object({ seq: z.number().int().min(0), ops: z.array(z.unknown()).max(L.opsPerWrite * 10), title: z.string().max(L.title * 4).optional(), undo: z.boolean().optional() });
/** An undo larger than this could not be sent back in one write. */
const UNDO_CHARS = BODY_BYTES / 4;
const fileName = (title: string) => title.replace(/[^\w .-]+/g, "").trim().slice(0, 80) || "sheet";

/** The person's side of sheets: list, open, create, edit, delete and download. A sheet is seen only by someone who can see
 * its conversation, and changed only by someone who may chat in it. */
export function createSheetRoutes(deps: SheetRoutesDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    const match = ROUTE.exec(path);
    if (!match) return PASS;
    const store = deps.store();
    if (!store) return json(res, 503, { error: "Sheets are unavailable." });
    const visible = deps.visible(auth);
    const [, sheetId, action] = match;
    const author: SheetAuthor = { kind: "person", id: deps.person(auth) };
    const notFound = () => json(res, 404, { error: "This sheet does not exist.", code: "sheet_not_found" });
    const allowWrite = (threadId: string): boolean => {
      const bots = deps.threadBots(threadId);
      const levels = bots.map((botId) => visible.level(botId));
      if (!bots.length || levels.includes("none")) {
        json(res, 404, { error: "This conversation does not exist.", code: "sheet_not_found" });
        return false;
      }
      if (!levels.every((level) => atLeast(level, "chat"))) {
        json(res, 403, { error: "You can read this sheet, but you cannot change it.", code: "sheet_read_only" });
        return false;
      }
      return true;
    };

    if (!sheetId) {
      if (method === "GET") {
        const threadId = url.searchParams.get("threadId");
        // Security: across conversations, a sheet is listed only when the person can see its conversation.
        if (!threadId && url.searchParams.get("recent") === "1") {
          return json(res, 200, { sheets: store.recent(RECENT_READ).filter((summary) => visible.thread(summary.threadId)).slice(0, RECENT_SENT) });
        }
        if (!threadId) return json(res, 400, { error: "Say which conversation to list." });
        if (!visible.thread(threadId)) return json(res, 404, { error: "This conversation does not exist.", code: "sheet_not_found" });
        return json(res, 200, { sheets: store.list(threadId) });
      }
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      const parsed = createBody.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "Say which conversation the sheet belongs to." });
      const { threadId, title } = parsed.data;
      if (!visible.thread(threadId)) return json(res, 404, { error: "This conversation does not exist.", code: "sheet_not_found" });
      if (!allowWrite(threadId)) return;
      const created = store.create({ threadId, title: title ?? "", creator: author });
      if (!created) return json(res, 409, { error: `This conversation already has ${L.perThread} sheets.`, code: "sheet_limit" });
      deps.changed({ state: created });
      return json(res, 201, created);
    }

    const summary = store.summary(sheetId);
    if (!summary || !visible.thread(summary.threadId)) return notFound();

    if (!action) {
      if (method === "GET") return json(res, 200, store.get(sheetId));
      if (method !== "DELETE") return json(res, 405, { error: "method not allowed" });
      if (!allowWrite(summary.threadId)) return;
      if (store.remove(sheetId)) deps.changed({ removed: summary });
      return json(res, 200, { ok: true });
    }

    if (action === "csv" || action === "xlsx") {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      const sheet = store.get(sheetId)!;
      const tab = sheet.tabs.find((one) => one.id === url.searchParams.get("tab")) ?? sheet.tabs[0]!;
      let body: string | Buffer;
      try {
        body = action === "csv" ? `\uFEFF${sheetCsv(sheet, tab)}` : sheetXlsx(sheet);
      } catch (error) {
        if (error instanceof ExportTooBig) return json(res, 413, { error: error.message, code: "sheet_too_big" });
        throw error;
      }
      if (action === "csv") {
        const name = sheet.tabs.length > 1 ? `${fileName(sheet.title)} - ${fileName(tab.name)}` : fileName(sheet.title);
        res.writeHead(200, {
          "content-type": "text/csv; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff",
          "content-disposition": `attachment; filename="${name}.csv"`,
        });
        res.end(body);
        return;
      }
      res.writeHead(200, {
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "cache-control": "no-store", "x-content-type-options": "nosniff",
        "content-disposition": `attachment; filename="${fileName(sheet.title)}.xlsx"`, "content-length": String(body.length),
      });
      res.end(body);
      return;
    }

    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    if (!allowWrite(summary.threadId)) return;
    const parsed = writeBody.safeParse(await readBody(req, BODY_BYTES));
    if (!parsed.success) return json(res, 400, { error: "Send seq and ops.", code: "sheet_shape" });
    const outcome = store.write(sheetId, { ops: parsed.data.ops, author, base: parsed.data.seq, undo: parsed.data.undo === true, cellsPerWrite: L.cells, ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}) });
    if (!outcome.ok) {
      if (outcome.code === "sheet_not_found") return notFound();
      const error = outcome.refused.some((one) => one.code === "sheet_changed" || one.code === "bad_seq")
        ? "Someone else changed this sheet. It was loaded again." : "This change could not be saved. The sheet was loaded again.";
      return json(res, 409, { error, code: "sheet_refused", refused: outcome.refused, sheet: store.get(sheetId) });
    }
    deps.changed({ state: outcome.state });
    const undo = outcome.undo && JSON.stringify(outcome.undo).length <= UNDO_CHARS ? outcome.undo : null;
    return json(res, 200, { ...outcome.state, addedTabs: outcome.addedTabs, ...(parsed.data.undo ? { undo } : {}) });
  };
}

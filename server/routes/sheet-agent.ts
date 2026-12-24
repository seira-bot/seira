import { z } from "zod";

import { parseCellRange, SHEET_ID_PATTERN, SHEET_LIMITS as L, type SheetState, type SheetSummary } from "../../shared/sheet.ts";
import type { InternalTriggerContext } from "../app-trigger-host.ts";
import { sheetView } from "../sheets/outline.ts";
import type { SheetMade, SheetStore } from "../sheets/store.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

export const SHEET_AGENT_ROUTE = "/api/internal/sheet";
const GUEST_REFUSAL = "Only the Cloud's owner can change sheets. Answer in the chat instead, or tell them to ask the owner.";
const NOT_FOUND = "This sheet does not exist in this conversation. Call sheet action=list to see them.";
const BODY_BYTES = 4_000_000;

export interface SheetAgentDeps {
  store(): SheetStore | null;
  /** A sheet changed: tell the open windows and show it in the chat. */
  changed(input: { state: SheetState; from: InternalTriggerContext["from"]; cells: number; shape: number; created?: boolean; made?: SheetMade }): void;
}

const body = z.object({
  action: z.enum(["list", "create", "read", "write"]),
  sheetId: z.string().regex(SHEET_ID_PATTERN).optional(),
  title: z.string().max(L.title * 4).optional(),
  seq: z.number().int().min(0).optional(),
  tab: z.string().max(12).optional(),
  range: z.string().max(20).optional(),
  ops: z.array(z.unknown()).max(L.opsPerWrite).optional(),
}).passthrough();

const brief = (summary: SheetSummary) => ({ id: summary.id, title: summary.title, seq: summary.seq, tabs: summary.tabCount });
const listed = (summary: SheetSummary) => ({ id: summary.id, title: summary.title, tabs: summary.tabCount });

/** The `sheet` tool's route. A bot reads and writes only the sheets of the conversation its turn runs in. */
export function createSheetAgentRoutes(deps: SheetAgentDeps): (context: InternalTriggerContext) => RouteHandler {
  return (context) => async ({ req, res, path, method, json, readBody }: RouteContext) => {
    if (path !== SHEET_AGENT_ROUTE || method !== "POST") return PASS;
    const store = deps.store();
    if (!store) return json(res, 503, { error: "Sheets are unavailable." });
    if (!context.ownsThread(context.from.id, context.threadId)) return json(res, 403, { error: "source conversation does not belong to sender" });
    const parsed = body.safeParse(await readBody(req, BODY_BYTES));
    if (!parsed.success) return json(res, 400, { error: "Send an action (list, create, read or write) and a valid sheet_id.", code: "sheet_shape" });
    const input = parsed.data, bot = context.from, author = { kind: "bot", id: bot.id } as const;

    // Security: a list shows no seq. A seq comes only with content the bot read or wrote, so it can't skip a person's edit.
    if (input.action === "list") return json(res, 200, { sheets: store.list(context.threadId).map(listed) });
    if (input.action !== "read") {
      if (context.guestDriven) return json(res, 403, { error: GUEST_REFUSAL, code: "sheet_read_only" });
      if (!context.canCommit()) return json(res, 401, { error: "The requesting turn ended before this change could be saved" });
    }

    if (input.action === "create") {
      const created = store.create({ threadId: context.threadId, title: input.title ?? "", creator: author });
      if (!created) return json(res, 409, { error: `This conversation already has ${L.perThread} sheets. Write in one of them.`, code: "sheet_limit" });
      deps.changed({ state: created, from: bot, cells: 0, shape: 0, created: true });
      return json(res, 201, { sheet: brief(created), text: sheetView(created).text });
    }

    // Security: a sheet id from another conversation answers as if it did not exist.
    const sheet = input.sheetId ? store.get(input.sheetId) : null;
    if (!sheet || sheet.threadId !== context.threadId) return json(res, 404, { error: input.sheetId ? NOT_FOUND : "Say which sheet with sheet_id.", code: "sheet_not_found" });

    // Security: only a read that shows every cell gives the sheet's seq. A part (one tab, a range, or a cut read) gives each
    // cell's own seq instead, so a write can't pass over a cell the bot never read.
    if (input.action === "read") {
      const tab = input.tab === undefined ? undefined : sheet.tabs.find((one) => one.id === input.tab);
      if (input.tab !== undefined && !tab) return json(res, 404, { error: "tab is a tab id of this sheet, such as t1.", code: "tab_not_found" });
      const range = input.range === undefined ? null : parseCellRange(input.range, (tab ?? sheet.tabs[0]!).rows);
      if (input.range !== undefined && !range) return json(res, 400, { error: "range is A1:D50, or whole columns such as B:D.", code: "sheet_shape" });
      const whole = sheetView(sheet);
      if (!tab && !range && whole.whole) return json(res, 200, { sheet: brief(sheet), text: whole.text });
      const { seq: _seq, ...part } = brief(sheet);
      const view = sheetView(sheet, { tab: tab ?? (range ? sheet.tabs[0] : undefined), ...(range ? { from: range.from, to: range.to } : {}), seq: true });
      return json(res, 200, { sheet: part, text: view.text });
    }

    if (input.seq === undefined && input.title !== undefined) return json(res, 400, { error: "Send seq from a whole read to rename the sheet.", code: "sheet_shape" });
    if (!input.ops?.length && input.title === undefined) return json(res, 400, { error: "Send ops: set, clear, or tab, row and column steps.", code: "sheet_shape" });
    const outcome = store.write(sheet.id, { ops: input.ops ?? [], author, base: input.seq ?? null, ...(input.title !== undefined ? { title: input.title } : {}) });
    if (!outcome.ok) {
      if (outcome.code === "sheet_not_found") return json(res, 404, { error: NOT_FOUND, code: outcome.code });
      return json(res, 409, { error: "Nothing was changed.", code: "sheet_refused", refused: outcome.refused });
    }
    deps.changed({ state: outcome.state, from: bot, cells: outcome.cells, shape: outcome.shape, made: outcome.made });
    // Security: when someone else wrote after the bot's base, the answer keeps that base, so the next write is still
    // checked against the change the bot has not read.
    const { seq: _seq, ...written } = brief(outcome.state);
    const missed = outcome.seen !== null && outcome.seen < outcome.state.seq;
    return json(res, 200, {
      sheet: outcome.seen === null ? written : { ...written, seq: outcome.seen }, ...(missed ? { missed: true } : {}),
      cells: outcome.cells, shape: outcome.shape, addedTabs: outcome.addedTabs.map((id) => ({ id, name: outcome.state.tabs.find((tab) => tab.id === id)?.name })),
    });
  };
}

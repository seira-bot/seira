import { FORMULA_FUNCTIONS } from "../../shared/sheet-formula.ts";
import { SHEET_LIMITS } from "../../shared/sheet.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const SHEET_TOOL_NAMES: ReadonlySet<string> = new Set(["sheet"]);
const L = SHEET_LIMITS;

export const SHEET_TOOL_DEFINITION = {
  name: "sheet",
  description:
    "A spreadsheet of this chat that you and the person fill together; they edit it beside the chat. Use it for tables, budgets, lists and numbers to keep, instead of a long table in a reply. "
    + "read: one line per row, `row| A: value | B: =formula → value`. write: one batch, all or nothing, up to "
    + `${L.opsPerWrite} ops: {op:"set",tab,at:"A1",values:[[row],[row]]} (a value starting with = is a formula; "" clears), {op:"clear",tab,range}, `
    + `{op:"add_tab",name}, {op:"rename_tab",tab,name}, {op:"delete_tab",tab}, {op:"insert_rows"|"delete_rows",tab,at:row number,count}, {op:"insert_columns"|"delete_columns",tab,at:"C",count}, `
    + `{op:"format",tab,columns:"B:C",format:{kind:text|number|currency|percent|date,decimals?,currency?}}, {op:"style",tab,range:"A1:F1",style:{bold?,fill?:gray|yellow|orange|pink|green|blue|purple,align?:left|center|right}} (null takes a part away), {op:"sort",tab,range:"A2:F40" (no header or total row),by:"C",order:asc|desc}, {op:"freeze",tab,rows:1,columns:0} (keeps them in view). tab is a tab id such as t1. `
    + `Formulas: + - * / ^ & comparisons, A1, A1:B9, B:B, 'Tab name'!A1, and ${FORMULA_FUNCTIONS.length} functions such as SUM, AVERAGE, IF, SUMIF, VLOOKUP, INDEX, MATCH, ROUND, TEXTJOIN, DATE. A read shows a formula's error after →, such as #REF! or #DIV/0!: fix it. `
    + "Send seq from your last create, write or whole read; a cell the person changed after it is refused, so read again. A part read (tab, range, or a big sheet) has no seq: put the newest @seq you read as seen on each op. "
    + "Make it easy to read: a bold gray header row that stays in view, a format on each column of money, percents or dates, formulas for totals, and fill only where a color means something. "
    + "A person opens an Excel or CSV file from a new, empty sheet. The person can undo your change from its card, so read again when they say it is gone. Don't paste the sheet into your reply.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["list", "create", "read", "write"] },
      sheet_id: { type: "string", description: "read, write: from list or create." },
      title: { type: "string", maxLength: L.title, description: "create: its title. write: a new title." },
      seq: { type: "integer", minimum: 0, description: "write: the sheet's change from your last create, write or whole read." },
      tab: { type: "string", description: "read: only this tab." },
      range: { type: "string", description: "read: only these cells, such as A1:F40 (on tab, or the first tab)." },
      ops: { type: "array", maxItems: L.opsPerWrite, items: { type: "object", additionalProperties: true }, description: "write: the changes. Each may carry seen: the newest @seq from a part read." },
    },
    required: ["action"],
  },
};

const ACTIONS: ReadonlySet<string> = new Set(["list", "create", "read", "write"]);
type Brief = { id: string; title: string; seq?: number; tabs: number };

function problemText(body: Json): string {
  const refused = Array.isArray(body.refused) ? (body.refused as Array<{ index?: unknown; id?: unknown; code?: unknown; message?: unknown }>) : [];
  const lines = refused.slice(0, 10).map((one) => `- op ${String(one.index)}${one.id ? ` (${String(one.id)})` : ""}: ${String(one.code)}: ${String(one.message)}`);
  const more = refused.length > 10 ? `\n- and ${refused.length - 10} more` : "";
  const code = typeof body.code === "string" ? ` [${body.code}]` : "";
  return `${String(body.error ?? "The sheet call was refused.")}${code}${lines.length ? `\n${lines.join("\n")}${more}` : ""}${refused.length ? "\nNothing was changed. Fix these and write the whole batch again." : ""}`;
}

function describe(action: string, body: Json): string {
  if (action === "list") {
    const sheets = (body.sheets as Brief[]) ?? [];
    return sheets.length ? `${sheets.map((one) => `${one.id} ${JSON.stringify(one.title)}, ${one.tabs} tabs`).join("\n")}\nRead a sheet to get its seq before you write.` : "No sheets in this conversation. Call sheet action=create.";
  }
  const sheet = body.sheet as Brief;
  if (action === "create") return `Created the sheet ${sheet.id} (seq ${sheet.seq}) with one empty tab:\n${String(body.text)}\nIt shows as a card in the chat. Call sheet action=write with sheet_id ${sheet.id} and seq ${sheet.seq}.`;
  if (action === "read") {
    const head = sheet.seq === undefined ? `${JSON.stringify(sheet.title)}, part of the sheet, each cell and tab with its @seq` : `${JSON.stringify(sheet.title)} seq ${sheet.seq}`;
    const tail = sheet.seq === undefined ? "\nThis is part of the sheet, so it has no seq: put the newest @seq you read as seen on each op." : "";
    return `${head}:\n${String(body.text)}${tail}`;
  }
  const tabs = Array.isArray(body.addedTabs) && body.addedTabs.length ? ` New tabs: ${(body.addedTabs as Array<{ id: string; name: string }>).map((tab) => `${tab.id} ${JSON.stringify(tab.name)}`).join(", ")}.` : "";
  const missed = body.missed === true ? " Someone else changed it since your last read: read it again before you write more." : "";
  const next = sheet.seq === undefined ? "name seen on each op you send next, or read the whole sheet for a seq" : `send seq ${sheet.seq} with your next write`;
  return `Wrote to ${JSON.stringify(sheet.title)}: ${String(body.cells ?? 0)} cells, ${String(body.shape ?? 0)} changes to tabs, rows or columns; ${next}.${tabs}${missed}`;
}

export async function callSheetTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const action = typeof args.action === "string" ? args.action : "";
  if (!ACTIONS.has(action)) return { text: "sheet action is list, create, read or write.", isError: true };
  const { sheet_id: sheetId, ...rest } = args;
  const { ok, status, body } = await context.client.apiResponse("/api/internal/sheet", {
    method: "POST",
    body: JSON.stringify({ fromBotId: context.botId, fromThreadId: context.threadId, ...rest, ...(sheetId !== undefined ? { sheetId } : {}) }),
  });
  if (!ok) return { text: problemText(body.error === undefined && status ? { ...body, error: `HTTP ${status}` } : body), isError: true };
  return { text: describe(action, body) };
}

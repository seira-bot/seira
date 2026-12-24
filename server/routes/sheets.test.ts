import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { BotAccessLevel } from "../../shared/bot-access.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { InternalTriggerContext } from "../app-trigger-host.ts";
import { callSheetTool } from "../drivers/agents-sheet-tool.ts";
import { openSheetStore, type SheetStore } from "../sheets/store.ts";
import { unzipText } from "../testing/zip-fixture.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createSheetAgentRoutes } from "./sheet-agent.ts";
import { createSheetRoutes } from "./sheets.ts";
import { PASS, type RouteContext } from "./table.ts";

interface Reply { status: number; body?: any; headers?: Record<string, string>; text?: string | Buffer }

let store: SheetStore;
let hidden: string[];
let levels: Record<string, BotAccessLevel>;
beforeEach(() => {
  store = openSheetStore(":memory:");
  hidden = [];
  levels = {};
});
afterEach(() => store.close());

const visible = { everything: false, thread: (id: string) => !hidden.includes(id), level: (id: string) => levels[id] ?? "chat" } as unknown as VisibleSet;
const threadBots = (threadId: string) => (threadId.startsWith("t-") ? [`bot-${threadId.slice(2)}`] : []);
const route = createSheetRoutes({ store: () => store, visible: () => visible, threadBots, person: () => "p_ada", changed: () => {} });
const auth = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;

async function call(method: string, path: string, body: unknown = {}): Promise<Reply> {
  const reply: Reply = { status: 0 };
  const res = {
    writeHead: (status: number, sent: Record<string, string>) => { reply.status = status; reply.headers = sent; },
    end: (text?: string | Buffer) => { if (text !== undefined) reply.text = text; },
  } as unknown as ServerResponse;
  const out = await route({
    req: { headers: {} } as unknown as IncomingMessage, res, url: new URL(path, "http://127.0.0.1"), path: path.split("?")[0]!, method, auth,
    readBody: (async () => body) as RouteContext["readBody"],
    json: ((_res: ServerResponse, status: number, sent: unknown) => { reply.status = status; reply.body = sent; }) as RouteContext["json"],
  });
  if (out === PASS) reply.status = -1;
  return reply;
}

const member = (id: string) => ({ id, name: id, color: "blue" }) as unknown as InternalTriggerContext["from"];
function agent(context: Partial<InternalTriggerContext> = {}) {
  const posted: Array<{ cells: number; shape: number; created?: boolean }> = [];
  const routes = createSheetAgentRoutes({ store: () => store, changed: ({ cells, shape, created }) => void posted.push({ cells, shape, ...(created ? { created } : {}) }) });
  const current: InternalTriggerContext = {
    from: member("scout"), threadId: "t-1", ownsThread: (botId, threadId) => botId === "scout" && threadId === "t-1",
    guestDriven: false, outsideDriven: () => false, canCommit: () => true, ...context,
  };
  const send = async (body: Record<string, unknown>) => {
    const reply: Reply = { status: 0 };
    await routes(current)({
      req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL("http://x/api/internal/sheet"), path: "/api/internal/sheet", method: "POST", auth,
      readBody: (async () => body) as RouteContext["readBody"],
      json: ((_res: ServerResponse, status: number, sent: unknown) => { reply.status = status; reply.body = sent; }) as RouteContext["json"],
    });
    return reply;
  };
  const tool = (args: Record<string, unknown>) => callSheetTool(args as never, { botId: "scout", threadId: "t-1", client: {
    apiResponse: async (_path: string, init: RequestInit) => {
      const { fromBotId: _bot, fromThreadId: _thread, ...rest } = JSON.parse(String(init.body)) as Record<string, unknown>;
      const { status, body } = await send(rest);
      return { ok: status < 300, status, body };
    },
  } } as never);
  return { send, tool, posted };
}

describe("opening a file in a new sheet", () => {
  const sent: string[] = [];
  const fileRoute = createSheetRoutes({ store: () => store, visible: () => visible, threadBots, person: () => "p_ada", changed: (input) => void sent.push("state" in input ? input.state.id : "gone") });
  async function upload(id: string, name: string, file: string | Buffer, type = "application/octet-stream") {
    const reply: Reply = { status: 0 };
    const path = `/api/sheets/${id}/import`;
    await fileRoute({
      req: Object.assign(Readable.from([Buffer.from(file as string)]), { headers: { "content-type": type } }) as unknown as IncomingMessage, res: {} as ServerResponse,
      url: new URL(`${path}?name=${encodeURIComponent(name)}`, "http://127.0.0.1"), path, method: "POST", auth, readBody: (async () => ({})) as RouteContext["readBody"],
      json: ((_res: ServerResponse, status: number, body: unknown) => { reply.status = status; reply.body = body; }) as RouteContext["json"],
    });
    return reply;
  }

  it("fills an empty sheet, names it after the file, and leaves one that holds something", async () => {
    const id = store.create({ threadId: "t-1", title: "", creator: { kind: "person", id: "p_ada" } })!.id;
    expect(await upload(id, "costs 2026.csv", "Item,Cost\nTea,4")).toMatchObject({ status: 200, body: { title: "costs 2026", seq: 1, tabs: [{ name: "costs 2026", cells: { B2: { v: "4", seq: 1, by: { id: "p_ada" } } } }] } });
    expect(sent).toEqual([id]);
    expect(await upload(id, "more.csv", "x")).toMatchObject({ status: 409, body: { code: "sheet_not_empty" } });
    expect((await call("POST", `/api/sheets/${id}/write`, { seq: 1, ops: [{ op: "set", tab: store.get(id)!.tabs[0]!.id, at: "B2", values: [["5"]] }] })).status).toBe(200);
  });

  it("says what is wrong with a file, and takes none from someone who can't write there or from a plain form", async () => {
    const id = store.create({ threadId: "t-1", title: "Mine", creator: { kind: "person", id: "p_ada" } })!.id;
    expect(await upload(id, "x.xlsx", "PK\x03\x04 broken")).toMatchObject({ status: 422, body: { code: "file_unreadable" } });
    expect(await upload(id, "x.csv", Buffer.alloc(10_000_001, 65))).toMatchObject({ status: 413, body: { code: "file_too_big" } });
    expect((await upload(id, "x.csv", "a", "text/plain")).status).toBe(415);
    levels["bot-1"] = "view";
    expect((await upload(id, "x.csv", "a")).status).toBe(403);
    hidden = ["t-1"];
    expect((await upload(id, "x.csv", "a")).status).toBe(404);
    expect(store.get(id)).toMatchObject({ seq: 0, title: "Mine" });
  });
});

describe("the sheet routes", () => {
  it("creates, writes and downloads a sheet of a conversation the person can see", async () => {
    const made = await call("POST", "/api/sheets", { threadId: "t-1", title: "Budget" });
    expect(made.status).toBe(201);
    const id = made.body.id as string;
    const wrote = await call("POST", `/api/sheets/${id}/write`, { seq: 0, ops: [
      { op: "set", tab: "t1", at: "A1", values: [["Item", "Cost"], ["Rent", 100], ["Food", "50.5"], ["Total", "=SUM(B2:B3)"], ["=cmd|' /C calc'!A0", "x"]] },
      { op: "format", tab: "t1", columns: "B", format: { kind: "currency", currency: "IDR", decimals: 0 } },
      { op: "add_tab", name: "Notes" },
    ] });
    expect(wrote.status).toBe(200);
    expect(wrote.body.seq).toBe(1);
    expect(wrote.body.tabs[0].cells.B4.v).toBe("=SUM(B2:B3)");
    expect((await call("GET", "/api/sheets?threadId=t-1")).body.sheets.map((sheet: { id: string }) => sheet.id)).toEqual([id]);

    const csv = await call("GET", `/api/sheets/${id}/csv?tab=t1`);
    expect(csv.headers!["content-disposition"]).toBe('attachment; filename="Budget - Sheet1.csv"');
    expect(String(csv.text)).toBe("\uFEFFItem,Cost\r\nRent,100\r\nFood,50.5\r\nTotal,150.5\r\n#ERROR!,x\r\n");

    const xlsx = await call("GET", `/api/sheets/${id}/xlsx`);
    expect(xlsx.headers!["content-type"]).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const files = unzipText(xlsx.text as Buffer);
    expect(Object.keys(files)).toEqual(["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"]);
    expect(files["xl/workbook.xml"]).toContain('<sheet name="Notes" sheetId="2" r:id="rId2"/>');
    expect(files["xl/worksheets/sheet1.xml"]).toContain('<c r="B4" s="1"><f>SUM(B2:B3)</f><v>150.5</v></c>');
    expect(files["xl/styles.xml"]).toContain('formatCode="&quot;IDR&quot; #,##0"');
  });

  it("hides a sheet of a hidden conversation and lets a viewer read but not write", async () => {
    const id = (await call("POST", "/api/sheets", { threadId: "t-1" })).body.id as string;
    hidden = ["t-1"];
    expect((await call("GET", `/api/sheets/${id}`)).status).toBe(404);
    expect((await call("GET", `/api/sheets/${id}/xlsx`)).status).toBe(404);
    hidden = [];
    levels = { "bot-1": "view" };
    expect((await call("GET", `/api/sheets/${id}`)).status).toBe(200);
    const refused = await call("POST", `/api/sheets/${id}/write`, { seq: 0, ops: [{ op: "set", tab: "t1", at: "A1", values: [["x"]] }] });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("sheet_read_only");
  });
});

describe("the sheet tool", () => {
  it("creates and fills a sheet, and reads it back with formula values", async () => {
    const { tool, posted } = agent();
    const created = await tool({ action: "create", title: "Plan" });
    const id = /sht_[0-9a-z]{16}/.exec(created.text)![0];
    expect(created.text).toContain("seq 0");
    const wrote = await tool({ action: "write", sheet_id: id, seq: 0, ops: [{ op: "set", tab: "t1", at: "A1", values: [["a", 2], ["b", 3], ["sum", "=SUM(B1:B2)"]] }] });
    expect(wrote.isError).toBeUndefined();
    expect(wrote.text).toContain("6 cells");
    expect(wrote.text).toContain("send seq 1");
    const read = await tool({ action: "read", sheet_id: id });
    expect(read.text).toContain('"Plan" seq 1');
    expect(read.text).toContain("3| A: sum | B: =SUM(B1:B2) → 5");
    expect(posted).toEqual([{ cells: 0, shape: 0, created: true }, { cells: 6, shape: 0 }]);
    expect((await tool({ action: "list" })).text).not.toMatch(/seq \d/);
  });

  it("refuses a cell the person changed after the bot's read, and keeps the base after another's change", async () => {
    const { send } = agent();
    const id = (await send({ action: "create" })).body.sheet.id as string;
    await send({ action: "write", sheetId: id, seq: 0, ops: [{ op: "set", tab: "t1", at: "A1", values: [["one", "two"]] }] });
    await call("POST", `/api/sheets/${id}/write`, { seq: 1, ops: [{ op: "set", tab: "t1", at: "A1", values: [["mine"]] }] });
    const refused = await send({ action: "write", sheetId: id, seq: 1, ops: [{ op: "set", tab: "t1", at: "A1", values: [["bot"]] }] });
    expect(refused.status).toBe(409);
    expect(refused.body.refused[0]).toMatchObject({ code: "sheet_changed", id: "A1" });
    const other = await send({ action: "write", sheetId: id, seq: 1, ops: [{ op: "set", tab: "t1", at: "B1", values: [["bot"]] }] });
    expect(other.body).toMatchObject({ sheet: { seq: 1 }, missed: true });
    const blind = await send({ action: "write", sheetId: id, ops: [{ op: "set", tab: "t1", at: "A1", values: [["bot"]] }] });
    expect(blind.body.refused[0].code).toBe("sheet_changed");
    expect((await send({ action: "write", sheetId: id, seq: 9, ops: [{ op: "set", tab: "t1", at: "C1", values: [["x"]] }] })).body.refused[0].code).toBe("bad_seq");
  });

  it("gives a part read each cell's seq and checks seen against it", async () => {
    const { send } = agent();
    const id = (await send({ action: "create" })).body.sheet.id as string;
    await call("POST", `/api/sheets/${id}/write`, { seq: 0, ops: [{ op: "set", tab: "t1", at: "A1", values: [["a"], ["b"]] }] });
    await call("POST", `/api/sheets/${id}/write`, { seq: 1, ops: [{ op: "set", tab: "t1", at: "A2", values: [["b2"]] }] });
    const part = await send({ action: "read", sheetId: id, range: "A1:A1" });
    expect(part.body.sheet.seq).toBeUndefined();
    expect(part.body.text).toContain("1| A: a @1");
    expect((await send({ action: "write", sheetId: id, ops: [{ op: "set", tab: "t1", at: "A1", values: [["bot"]], seen: 2 }] })).body.refused[0].code).toBe("bad_seq");
    expect((await send({ action: "write", sheetId: id, ops: [{ op: "set", tab: "t1", at: "A1", values: [["bot"], ["bot"]], seen: 1 }] })).body.refused[0]).toMatchObject({ code: "sheet_changed", id: "A2" });
    const ok = await send({ action: "write", sheetId: id, ops: [{ op: "set", tab: "t1", at: "A1", values: [["bot"]], seen: 1 }] });
    expect(ok.status).toBe(200);
    expect(ok.body.sheet.seq).toBeUndefined();
  });

  it("moves cells and formulas when rows are inserted, and refuses a write from before the move", async () => {
    const { send } = agent();
    const id = (await send({ action: "create" })).body.sheet.id as string;
    await send({ action: "write", sheetId: id, seq: 0, ops: [{ op: "set", tab: "t1", at: "A1", values: [["1"], ["2"], ["=SUM(A1:A2)"]] }, { op: "add_tab", name: "Other" }] });
    await send({ action: "write", sheetId: id, seq: 1, ops: [{ op: "set", tab: "t2", at: "A1", values: [["=Sheet1!A3*2"]] }] });
    const moved = await send({ action: "write", sheetId: id, seq: 2, ops: [{ op: "insert_rows", tab: "t1", at: 2, count: 2 }] });
    expect(moved.status).toBe(200);
    const sheet = store.get(id)!;
    expect(Object.fromEntries(Object.entries(sheet.tabs[0]!.cells).map(([address, cell]) => [address, cell.v]))).toEqual({ A1: "1", A4: "2", A5: "=SUM(A1:A4)" });
    expect(sheet.tabs[1]!.cells.A1!.v).toBe("=Sheet1!A5*2");
    const stale = await call("POST", `/api/sheets/${id}/write`, { seq: 2, ops: [{ op: "set", tab: "t1", at: "A9", values: [["late"]] }] });
    expect(stale.status).toBe(409);
    expect(stale.body.refused[0].code).toBe("sheet_changed");
    const renamed = await send({ action: "write", sheetId: id, seq: 3, ops: [{ op: "rename_tab", tab: "t1", name: "My data" }] });
    expect(renamed.status).toBe(200);
    expect(store.get(id)!.tabs[1]!.cells.A1!.v).toBe("='My data'!A5*2");
    await send({ action: "write", sheetId: id, seq: 4, ops: [{ op: "delete_tab", tab: "t1" }] });
    expect(store.get(id)!.tabs[0]!.cells.A1!.v).toBe("=#REF!*2");
  });

  it("keeps a bot to its own conversation and a guest's turn to reading", async () => {
    const id = store.create({ threadId: "t-2", title: "Theirs", creator: { kind: "person", id: "p" } })!.id;
    expect((await agent().send({ action: "read", sheetId: id })).status).toBe(404);
    const mine = store.create({ threadId: "t-1", title: "Mine", creator: { kind: "person", id: "p" } })!.id;
    const guest = agent({ guestDriven: true });
    expect((await guest.send({ action: "read", sheetId: mine })).status).toBe(200);
    expect((await guest.send({ action: "write", sheetId: mine, seq: 0, ops: [{ op: "set", tab: "t1", at: "A1", values: [["x"]] }] })).status).toBe(403);
  });

  it("refuses a bad batch whole", async () => {
    const { send } = agent();
    const id = (await send({ action: "create" })).body.sheet.id as string;
    const refused = await send({ action: "write", sheetId: id, seq: 0, ops: [
      { op: "set", tab: "t1", at: "A1", values: [["fine"]] }, { op: "set", tab: "t9", at: "A1", values: [["x"]] }, { op: "rename_tab", tab: "t1", name: "bad:name" },
      { op: "set", tab: "t1", at: "A1", values: [[{ nested: true }]] }, { op: "delete_tab", tab: "t1" },
    ] });
    expect(refused.body.refused.map((one: { code: string }) => one.code)).toEqual(["tab_not_found", "bad_op", "bad_op", "bad_op"]);
    expect(store.get(id)!.tabs[0]!.cells).toEqual({});
  });
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { SheetCardData, SheetFrame, SheetOp } from "../../shared/sheet.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createSheets } from "./sheet-wiring.ts";

interface Row { id: string; text?: string; sheetCard?: SheetCardData; from?: { botId: string } }

let rows: Row[];
let frames: SheetFrame[];
let level: string;
let seen: boolean;
let wired: ReturnType<typeof createSheets>;
beforeEach(() => {
  rows = [];
  frames = [];
  level = "chat";
  seen = true;
  wired = createSheets({
    dataDir: ":memory:",
    store: {
      botByThread: () => ({ id: "scout" }) as never, groupByThread: () => undefined,
      messagesFor: () => rows as never,
      appendMessage: ((_thread: string, message: Omit<Row, "id">) => { rows.push({ id: `m${rows.length}`, ...message }); }) as never,
      patchMessage: ((_thread: string, id: string, patch: Partial<Row>) => { Object.assign(rows.find((row) => row.id === id)!, patch); }) as never,
    },
    emit: (frame) => void frames.push(frame),
    visible: () => ({ thread: () => seen, level: () => level }) as unknown as VisibleSet,
    person: () => "p_ada",
  });
});
afterEach(() => wired.store.close());

const auth = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
async function call(route: (context: never) => unknown, method: string, path: string, body: unknown = {}) {
  let status = 0, sent: any;
  await route({ req: { headers: {} }, res: {}, url: new URL(path, "http://127.0.0.1"), path, method, auth, readBody: async () => body, json: (_res: unknown, code: number, reply: unknown) => { status = code; sent = reply; } } as never);
  return { status, body: sent };
}
const tool = async (body: Record<string, unknown>) => call(wired.agentRoutes({
  from: { id: "scout", name: "Scout", color: "blue" }, threadId: "t-1", ownsThread: () => true, guestDriven: false, outsideDriven: () => false, canCommit: () => true,
} as never) as never, "POST", "/api/internal/sheet", body);
const undo = (writeId: string) => call(wired.routes as never, "POST", `/api/sheets/writes/${writeId}/undo`);
const set = (at: string, value: string): SheetOp => ({ op: "set", tab: "t1", at, values: [[value]] });
const write = async (sheetId: string, ...ops: SheetOp[]) => tool({ action: "write", sheetId, seq: wired.store.get(sheetId)!.seq, ops });
const cell = (sheetId: string, at: string) => wired.store.get(sheetId)!.tabs[0]!.cells[at]?.v ?? "";

describe("the card of a bot's change to a sheet", () => {
  it("counts writes in a row on one card, and its Undo takes all of them back", async () => {
    const id = (await tool({ action: "create", title: "Prices" })).body.sheet.id as string;
    expect(rows).toMatchObject([{ sheetCard: { cells: 0, shape: 0 } }]);
    expect(rows[0]!.sheetCard!.writeId).toBeUndefined();
    await write(id, set("A1", "Tea"));
    await write(id, { op: "width", tab: "t1", column: "A", width: 200 });
    await write(id, set("A2", "Milk"));
    expect(rows).toMatchObject([{ sheetCard: { cells: 2, seq: 3 } }]);
    const writeId = rows[0]!.sheetCard!.writeId!;
    frames.length = 0;
    expect(await undo(writeId)).toMatchObject({ status: 200, body: { restored: 3, skipped: 0, seq: 4 } });
    expect([cell(id, "A1"), cell(id, "A2"), wired.store.get(id)!.tabs[0]!.widths]).toEqual(["", "", {}]);
    expect(rows[0]!.sheetCard!.undone).toEqual({ restored: 3, skipped: 0 });
    expect(frames).toMatchObject([{ kind: "sheet.changed", sheetSeq: 4 }]);
    expect(await undo(writeId)).toMatchObject({ status: 409, body: { code: "already_undone" } });
    await write(id, set("A1", "Jam"));
    expect(rows).toHaveLength(2);
  });

  it("starts a new card after someone else wrote, so one Undo never spans their change", async () => {
    const id = (await tool({ action: "create", title: "Prices" })).body.sheet.id as string;
    await write(id, set("A1", "Tea"));
    wired.store.write(id, { ops: [set("A1", "Cocoa")], author: { kind: "person", id: "p_ada" }, base: 1 });
    await write(id, set("A1", "Jam"));
    expect(rows).toHaveLength(2);
    await undo(rows[1]!.sheetCard!.writeId!);
    expect(cell(id, "A1")).toBe("Cocoa");
  });

  it("takes back several cards from the newest to the oldest, also with someone's change between them", async () => {
    const id = (await tool({ action: "create", title: "Prices" })).body.sheet.id as string;
    const ada = (...ops: SheetOp[]) => wired.store.write(id, { ops, author: { kind: "person", id: "p_ada" }, base: wired.store.get(id)!.seq });
    ada(set("A1", "Tea"), set("C1", "=A1"));
    const before = wired.store.get(id)!.tabs.map(({ name, rows }) => ({ name, rows }));
    // The same cell three times, then rows and names that lean on the change before.
    const rounds: SheetOp[][] = [
      [set("A1", "Jam")], [set("A1", "Rice")], [set("A1", "Oats")],
      [{ op: "insert_rows", tab: "t1", at: 1 }, set("A1", "Item"), { op: "rename_tab", tab: "t1", name: "Shop" }],
      [set("A1", "Name"), { op: "insert_rows", tab: "t1", at: 2 }], [{ op: "delete_rows", tab: "t1", at: 1 }, { op: "rename_tab", tab: "t1", name: "Costs" }],
    ];
    for (const [index, ops] of rounds.entries()) {
      expect((await write(id, ...ops)).status).toBe(200);
      ada(set("F9", `note ${index}`));
    }
    const cards = rows.map((row) => row.sheetCard!.writeId).filter((one): one is string => Boolean(one));
    expect(cards).toHaveLength(rounds.length);
    for (const card of cards.reverse()) expect(await undo(card)).toMatchObject({ status: 200, body: { skipped: 0 } });
    expect([cell(id, "A1"), cell(id, "C1"), wired.store.get(id)!.tabs.map(({ name, rows }) => ({ name, rows }))]).toEqual(["Tea", "=A1", before]);
  });

  it("shows no card for widths alone", async () => {
    const id = wired.store.create({ threadId: "t-1", title: "Prices", creator: { kind: "person", id: "p_ada" } })!.id;
    await write(id, { op: "width", tab: "t1", column: "A", width: 200 });
    expect(rows).toEqual([]);
  });

  it("undoes only for someone who can see the chat and write in it", async () => {
    const id = (await tool({ action: "create", title: "Prices" })).body.sheet.id as string;
    await write(id, set("A1", "Tea"));
    const writeId = rows[0]!.sheetCard!.writeId!;
    seen = false;
    expect(await undo(writeId)).toMatchObject({ status: 404, body: { code: "sheet_not_found" } });
    seen = true;
    level = "view";
    expect(await undo(writeId)).toMatchObject({ status: 403, body: { code: "sheet_read_only" } });
    expect(await undo("shw_000000000000000000000000")).toMatchObject({ status: 404 });
    expect(cell(id, "A1")).toBe("Tea");
  });
});

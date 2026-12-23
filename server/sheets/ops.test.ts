import { describe, expect, it } from "vitest";

import type { SheetAuthor, SheetTab } from "../../shared/sheet.ts";
import { applySheetOps } from "./ops.ts";

const person: SheetAuthor = { kind: "person", id: "p" };
const bot: SheetAuthor = { kind: "bot", id: "scout" };
const tab = (id: string, name: string, cells: Record<string, [string, number, SheetAuthor]>): SheetTab =>
  ({ id, name, rows: 100, columns: 26, seq: 1, by: bot, cells: Object.fromEntries(Object.entries(cells).map(([at, [v, seq, by]]) => [at, { v, seq, by }])) });
const apply = (tabs: SheetTab[], ops: unknown[], author: SheetAuthor, base: number, seq: number) =>
  applySheetOps(tabs, ops, { author, seq, base, current: seq - 1, newTabId: () => "t9" });

describe("applySheetOps", () => {
  it("keeps a person's newer edit guarded when the bot's tab change rewrites its formula", () => {
    // The bot read at 3; the person then changed Costs!A1 at 5. The bot renames Sheet1 at 6.
    const tabs = [tab("t1", "Sheet1", { A1: ["10", 1, bot] }), tab("t2", "Costs", { A1: ["=Sheet1!A1*2", 5, person], A2: ["=Sheet1!A1", 2, bot] })];
    const renamed = apply(tabs, [{ op: "rename_tab", tab: "t1", name: "Inputs" }], bot, 3, 6);
    expect(renamed.ok).toBe(true);
    if (!renamed.ok) return;
    expect(renamed.tabs[1]!.cells.A1).toEqual({ v: "=Inputs!A1*2", seq: 6, by: person });
    expect(renamed.tabs[1]!.cells.A2).toEqual({ v: "=Inputs!A1", seq: 6, by: bot });
    // The bot's write from its old read is still refused over the person's edit.
    const stale = apply(renamed.tabs, [{ op: "set", tab: "t2", at: "A1", values: [["=1"]] }], bot, 3, 7);
    expect(stale).toMatchObject({ ok: false, refused: [{ code: "sheet_changed" }] });
  });

  it("refuses a tab change that would grow a formula past the cell limit, instead of cutting it", () => {
    const refs = Array.from({ length: 900 }, () => "A!A1").join("+");
    const tabs = [tab("t1", "A", { A1: ["1", 1, bot] }), tab("t2", "B", { A1: [`=${refs}`, 1, bot] })];
    const renamed = apply(tabs, [{ op: "rename_tab", tab: "t1", name: "Longer name" }], bot, 1, 2);
    expect(renamed).toMatchObject({ ok: false, refused: [{ code: "too_big", message: "The formula in A1 would grow past 5000 characters." }] });
  });

  it("bounds the formula rewriting one write may cause", () => {
    const cells: Record<string, [string, number, SheetAuthor]> = {};
    for (let row = 1; row <= 2_000; row++) cells[`A${row}`] = [`=Data!A${row}+Data!B${row}+Data!C${row}+Data!D${row}+Data!E${row}+Data!F${row}`, 1, bot];
    const tabs = [tab("t1", "Data", {}), tab("t2", "Sums", cells)];
    const names = Array.from({ length: 40 }, (_, i) => ({ op: "rename_tab", tab: "t1", name: i % 2 ? "Data" : "Data2" }));
    const started = Date.now();
    const result = apply(tabs, names, bot, 1, 2);
    expect(result.ok || result.refused[0]).toMatchObject({ code: "too_big", message: expect.stringContaining("smaller writes") });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(apply(tabs, names.slice(0, 2), bot, 1, 2).ok).toBe(true);
  });

  it("leaves formulas that can't name the changed tab alone", () => {
    const tabs = [tab("t1", "Data", { A1: ["=B1", 1, bot] }), tab("t2", "Other", { A1: ["=SUM(A2:A9)", 1, person] })];
    const inserted = apply(tabs, [{ op: "insert_rows", tab: "t1", at: 1 }], bot, 1, 2);
    expect(inserted.ok && inserted.tabs[1]!.cells.A1).toEqual({ v: "=SUM(A2:A9)", seq: 1, by: person });
    expect(inserted.ok && inserted.tabs[0]!.cells.A2).toEqual({ v: "=B2", seq: 2, by: bot });
  });

  it("always lets the first row or column change of a write run, however many formulas the sheet holds", () => {
    const cells: Record<string, [string, number, SheetAuthor]> = {};
    for (let row = 1; row <= 1_000; row++) {
      for (let col = 0; col < 20; col++) cells[`${String.fromCharCode(65 + col)}${row}`] = [`=SUM(B${row}:F${row})+ROUND(G${row}*H${row},2)-IFERROR(I${row}/J${row},0)`, 1, bot];
    }
    const tabs = [tab("t1", "Data", cells)];
    tabs[0]!.rows = 1_100;
    const result = apply(tabs, [{ op: "insert_rows", tab: "t1", at: 1 }], person, 1, 2);
    expect(result.ok).toBe(true);
    expect(result.ok && result.tabs[0]!.cells.A2!.v).toBe("=SUM(B2:F2)+ROUND(G2*H2,2)-IFERROR(I2/J2,0)");
    expect(apply(tabs, [{ op: "insert_rows", tab: "t1", at: 1 }, { op: "insert_rows", tab: "t1", at: 1 }], person, 1, 2))
      .toMatchObject({ ok: false, refused: [{ code: "too_big" }] });
  });

  it("keeps a cleared cell with who cleared it, so an older write can't fill it again unseen", () => {
    const tabs = [tab("t1", "Sheet1", { A1: ["10", 1, bot], A2: ["20", 1, bot] })];
    const cleared = apply(tabs, [{ op: "clear", tab: "t1", range: "A1" }, { op: "set", tab: "t1", at: "A2", values: [[""]] }], person, 1, 2);
    expect(cleared.ok && cleared.tabs[0]!.cells).toEqual({ A1: { v: "", seq: 2, by: person }, A2: { v: "", seq: 2, by: person } });
    if (!cleared.ok) return;
    expect(apply(cleared.tabs, [{ op: "set", tab: "t1", at: "A1", values: [["11"]] }], bot, 1, 3)).toMatchObject({ ok: false, refused: [{ code: "sheet_changed" }] });
    expect(apply(cleared.tabs, [{ op: "set", tab: "t1", at: "A1", values: [["11"]] }], bot, 2, 3).ok).toBe(true);
    expect(apply(cleared.tabs, [{ op: "clear", tab: "t1", range: "A1:A2" }], bot, 1, 3)).toMatchObject({ ok: true, cells: 0 });
  });

  it("forgets a cleared cell once the writers log no longer reaches back to it", () => {
    const tabs = [tab("t1", "Sheet1", { A1: ["", 2, person], A2: ["", 9, person], A3: ["x", 1, bot] })];
    const result = applySheetOps(tabs, [{ op: "set", tab: "t1", at: "B1", values: [["y"]] }], { author: bot, seq: 12, base: 11, current: 11, newTabId: () => "t9", keepClearedSince: 5 });
    expect(result.ok && Object.keys(result.tabs[0]!.cells).sort()).toEqual(["A2", "A3", "B1"]);
  });
});


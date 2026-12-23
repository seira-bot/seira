import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { SheetAuthor } from "../../shared/sheet.ts";
import { openSheetStore, type SheetStore } from "./store.ts";

const person: SheetAuthor = { kind: "person", id: "p" };
const bot: SheetAuthor = { kind: "bot", id: "scout" };
let store: SheetStore;
beforeEach(() => { store = openSheetStore(":memory:"); });
afterEach(() => store.close());

const start = () => {
  const sheet = store.create({ threadId: "th1", title: "Budget", creator: person })!;
  return { id: sheet.id, tab: sheet.tabs[0]!.id };
};
const write = (id: string, author: SheetAuthor, base: number | null, ops: unknown[]) => store.write(id, { ops, author, base });
const seq = (id: string) => store.get(id)!.seq;

describe("the sheet store", () => {
  it("refuses a base older than a cleared cell it no longer keeps, but not a write without a base", () => {
    const { id, tab } = start();
    expect(write(id, bot, 0, [{ op: "set", tab, at: "A1", values: [["10"]] }]).ok).toBe(true);
    expect(write(id, person, 1, [{ op: "clear", tab, range: "A1" }]).ok).toBe(true);
    const stale = [{ op: "set", tab, at: "A1", values: [["10"]] }];
    expect(write(id, bot, 1, stale)).toMatchObject({ ok: false, refused: [{ code: "sheet_changed" }] });
    for (let i = 0; i < 201; i++) expect(write(id, person, seq(id), [{ op: "set", tab, at: "B1", values: [[String(i)]] }]).ok).toBe(true);
    expect(store.get(id)!.tabs[0]!.cells.A1).toBeUndefined();
    expect(write(id, bot, 1, stale)).toMatchObject({ ok: false, refused: [{ code: "bad_seq" }] });
    expect(store.get(id)!.tabs[0]!.cells.A1).toBeUndefined();
    expect(write(id, person, null, [{ op: "set", tab, at: "C1", values: [["new"]] }])).toMatchObject({ ok: true });
    expect(write(id, bot, seq(id), stale)).toMatchObject({ ok: true });
  });

  it("keeps only the newest cleared cells, and refuses a base from before the ones it dropped", () => {
    const { id, tab } = start();
    const block = Array.from({ length: 1_000 }, () => Array.from({ length: 20 }, () => "x"));
    expect(write(id, person, 0, [{ op: "set", tab, at: "A1", values: block }]).ok).toBe(true);
    expect(write(id, person, 1, [{ op: "set", tab, at: "A1001", values: [["x"]] }]).ok).toBe(true);
    expect(write(id, person, 2, [{ op: "clear", tab, range: "A1001" }]).ok).toBe(true);
    expect(write(id, person, 3, [{ op: "clear", tab, range: "A1:T1000" }]).ok).toBe(true);
    const cells = store.get(id)!.tabs[0]!.cells;
    expect(Object.keys(cells)).toHaveLength(20_000);
    expect(cells.A1001).toBeUndefined();
    expect(write(id, bot, 2, [{ op: "set", tab, at: "A1001", values: [["old"]] }])).toMatchObject({ ok: false, refused: [{ code: "bad_seq" }] });
    expect(write(id, bot, 3, [{ op: "set", tab, at: "A1001", values: [["new"]] }]).ok).toBe(true);
  });
});

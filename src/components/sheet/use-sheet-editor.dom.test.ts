// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { openSheetStore, type SheetStore } from "../../../server/sheets/store";
import type { SheetOp, SheetState } from "../../../shared/sheet";

const ada = { kind: "person", id: "ada" } as const, scout = { kind: "bot", id: "scout" } as const;
let store: SheetStore;
let offline = false;
vi.mock("@/state/sheets", () => ({
  writeSheet: async (id: string, base: number, ops: SheetOp[], title?: string) => {
    if (offline) throw new Error("offline");
    const outcome = store.write(id, { ops, base, author: ada, undo: true, ...(title ? { title } : {}) });
    return outcome.ok ? { sheet: outcome.state, refused: null, undo: outcome.undo } : { sheet: store.get(id)!, refused: "refused" in outcome ? outcome.refused : [] };
  },
}));

const { useSheetEditor } = await import("./use-sheet-editor");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let editor: ReturnType<typeof useSheetEditor>;
let load: (sheet: SheetState) => void;
let id: string;
function Harness({ first }: { first: SheetState }) {
  const [sheet, setSheet] = useState(first);
  load = setSheet;
  editor = useSheetEditor(sheet, setSheet);
  return null;
}
beforeEach(async () => {
  offline = false;
  store = openSheetStore(":memory:");
  const first = store.create({ threadId: "t", title: "S", creator: ada })!;
  id = first.id;
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Harness, { first })));
});
afterEach(() => {
  act(() => root.unmount());
  store.close();
});

const type = (at: string, v: string) => act(async () => { await editor.send([{ op: "set", tab: "t1", at, values: [[v]] }]); });
const settle = () => new Promise((done) => setTimeout(done, 5));
const back = () => act(async () => { editor.undo(); await settle(); });
const again = () => act(async () => { editor.redo(); await settle(); });
const cell = (at: string) => store.get(id)!.tabs[0]!.cells[at]?.v ?? "";

it("takes changes back one by one and makes them again, until a new change", async () => {
  expect([editor.canUndo, editor.canRedo]).toEqual([false, false]);
  await type("A1", "1");
  await type("A1", "2");
  await back();
  expect([cell("A1"), editor.canUndo, editor.canRedo]).toEqual(["1", true, true]);
  await back();
  expect([cell("A1"), editor.canUndo, editor.canRedo]).toEqual(["", false, true]);
  await again();
  await again();
  expect([cell("A1"), editor.canUndo, editor.canRedo]).toEqual(["2", true, false]);
  await back();
  await type("B1", "x");
  expect(editor.canRedo).toBe(false);
});

it("undoes a change that is still being saved", async () => {
  await act(async () => {
    void editor.send([{ op: "set", tab: "t1", at: "A1", values: [["1"]] }]);
    editor.undo();
    await settle();
  });
  expect(cell("A1")).toBe("");
});

it("leaves a cell that a bot, or this person in another window, changed since", async () => {
  await type("A1", "1");
  store.write(id, { ops: [{ op: "set", tab: "t1", at: "A1", values: [["bot"]] }], author: scout, base: store.get(id)!.seq });
  await act(async () => load(store.get(id)!));
  await back();
  expect([cell("A1"), editor.note]).toEqual(["bot", "undo"]);

  await type("B2", "1");
  store.write(id, { ops: [{ op: "insert_rows", tab: "t1", at: 1 }], author: ada, base: store.get(id)!.seq });
  await act(async () => load(store.get(id)!));
  await back();
  expect([cell("B2"), cell("B3"), editor.note]).toEqual(["", "1", "undo"]);
});

it("keeps the step when the connection drops", async () => {
  await type("A1", "1");
  offline = true;
  await back();
  offline = false;
  expect([cell("A1"), editor.canUndo]).toEqual(["1", true]);
  await back();
  expect(cell("A1")).toBe("");
});

it("leaves the look of a cell alone that a bot styled since", async () => {
  await act(async () => { await editor.send([{ op: "style", tab: "t1", range: "B2", style: { bold: true } }]); });
  store.write(id, { ops: [{ op: "style", tab: "t1", range: "B2", style: { fill: "green" } }], base: store.get(id)!.seq, author: scout });
  await act(async () => load(store.get(id)!));
  await back();
  expect([store.get(id)!.tabs[0]!.styles, editor.note]).toEqual([{ B2: { bold: true, fill: "green" } }, "undo"]);
});

const mira = { kind: "person", id: "mira" } as const;
const others = async (ops: SheetOp[], author: typeof ada | typeof mira | typeof scout = scout) => {
  const outcome = store.write(id, { ops, author, base: store.get(id)!.seq });
  if (!outcome.ok) throw new Error("refused");
  await act(async () => load(store.get(id)!));
};
const send = (...ops: SheetOp[]) => act(async () => { await editor.send(ops); });
const set = (at: string, v: string): SheetOp => ({ op: "set", tab: "t1", at, values: [[v]] });

it("forgets the steps before one that moved cells and can't be taken back, so none lands in someone else's cell", async () => {
  await others([set("A4", "Mira's")], mira);
  await type("A3", "mine");
  await send({ op: "delete_rows", tab: "t1", at: 1 });
  await type("A3", "x");
  await back();
  expect(cell("A3")).toBe("Mira's");
  await others([set("F9", "bot")]);
  for (let i = 0; i < 3; i++) await back();
  expect([cell("A2"), cell("A3"), editor.note, editor.canUndo]).toEqual(["mine", "Mira's", "undo", false]);
});

it("leaves someone's words alone that this person wrote over and then brought back", async () => {
  await type("A1", "first");
  await others([set("A1", "Mira's")], mira);
  await type("A1", "second");
  await back();
  expect(cell("A1")).toBe("Mira's");
  await back();
  expect([cell("A1"), editor.note]).toEqual(["Mira's", "undo"]);
});

it("doesn't write at an old address after someone moved rows, also when this person changed the tab since", async () => {
  await type("A2", "tea");
  await send({ op: "clear", tab: "t1", range: "A2" });
  await others([{ op: "insert_rows", tab: "t1", at: 1 }]);
  await send({ op: "rename_tab", tab: "t1", name: "Shop" });
  await back();
  await back();
  expect([cell("A2"), cell("A3"), editor.note]).toEqual(["", "", "undo"]);
});

it("keeps an added row that holds words typed since, in another window too", async () => {
  await send({ op: "insert_rows", tab: "t1", at: 1 });
  await others([set("C1", "typed elsewhere")], ada);
  await back();
  expect([cell("C1"), editor.note]).toEqual(["typed elsewhere", "undo"]);
});

it("leaves a width that someone set since", async () => {
  await send({ op: "width", tab: "t1", column: "A", width: 200 });
  await others([{ op: "width", tab: "t1", column: "A", width: 300 }]);
  await back();
  expect(store.get(id)!.tabs[0]!.widths).toEqual({ A: 300 });
});

it("takes back a mix of edits, moved rows and looks all the way", async () => {
  await others([set("A1", "Tea"), set("A2", "=A1")], mira);
  const shown = () => JSON.stringify(Object.entries(store.get(id)!.tabs[0]!.cells).flatMap(([at, one]) => (one.v ? [[at, one.v]] : [])).sort());
  const before = shown();
  await type("B1", "4");
  await send({ op: "insert_rows", tab: "t1", at: 1 }, set("A1", "Item"));
  await send({ op: "style", tab: "t1", range: "A1:B1", style: { bold: true } });
  await send({ op: "delete_columns", tab: "t1", at: "A" });
  const after = shown();
  for (let i = 0; i < 4; i++) await back();
  expect([shown(), editor.canUndo, editor.note]).toEqual([before, false, null]);
  for (let i = 0; i < 4; i++) await again();
  expect([shown(), editor.canRedo]).toEqual([after, false]);
});

it("forgets the steps before a sort that can't be taken back", async () => {
  await others([set("A1", "c"), set("A2", "a"), set("A3", "b"), set("B2", "yes")]);
  await type("B1", "yes");
  await send({ op: "sort", tab: "t1", range: "A1:B3", by: "A", order: "asc" });
  await others([set("A1", "bot")]);
  await back();
  await back();
  expect([cell("B1"), cell("B3"), editor.note, editor.canUndo]).toEqual(["yes", "yes", "undo", false]);
});

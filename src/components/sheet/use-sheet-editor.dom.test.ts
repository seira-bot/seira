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

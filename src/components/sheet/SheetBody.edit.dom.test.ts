// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { SheetState, SheetTab } from "../../../shared/sheet";
import type { SheetHandle } from "./SheetBody";
import type { SheetEditor } from "./use-sheet-editor";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count, horizontal }: { count: number; horizontal?: boolean }) => {
    const size = horizontal ? 104 : 28;
    const items = Array.from({ length: Math.min(count, 8) }, (_, index) => ({ index, key: index, start: index * size, size, end: (index + 1) * size, lane: 0 }));
    return { getVirtualItems: () => items, getTotalSize: () => count * size, scrollToIndex: () => {}, measure: () => {}, scrollOffset: 0 };
  },
}));

const { SheetBody } = await import("./SheetBody");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const by = { kind: "person", id: "p" } as const;
const tab = (id: string, name: string): SheetTab => ({ id, name, rows: 20, columns: 6, seq: 1, by, cells: { A1: { v: "x", seq: 1, by } } });
const sheet = (seq: number, tabs: SheetTab[]): SheetState => ({ id: "sht_0123456789abcdef", threadId: "t", title: "S", seq, tabs, createdBy: by, createdAt: 0, updatedAt: 0 }) as unknown as SheetState;

let host: HTMLDivElement;
let root: Root;
let editor: SheetEditor;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  editor = { send: vi.fn(async () => true), pendingValue: () => undefined, version: 0, saving: false, note: null, clearNote: () => {}, undo: vi.fn(), redo: vi.fn(), canUndo: true, canRedo: false } as unknown as SheetEditor;
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const show = (state: SheetState) => act(() => root.render(createElement(SheetBody, { sheet: state, editor, canWrite: true })));
const grid = () => host.querySelector<HTMLDivElement>("[data-sheet-grid]")!;
const key = (target: Element, name: string) => act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });

it("sends a change with the sheet's change number from when the person made it", () => {
  show(sheet(5, [tab("t1", "Sheet1")]));
  act(() => grid().focus());
  key(grid(), "Delete");
  expect(editor.send).toHaveBeenCalledWith([{ op: "clear", tab: "t1", range: "A1:A1" }], { base: 5 });
});

it("drops a cell being typed into when its tab is deleted, so the text can't land in another tab", () => {
  show(sheet(5, [tab("t1", "Sheet1"), tab("t2", "Costs")]));
  act(() => host.querySelector<HTMLButtonElement>('[data-sheet-tab="t2"]')!.click());
  act(() => grid().focus());
  key(grid(), "q");
  expect(host.querySelector('input[aria-label="Edit A1"]')).not.toBeNull();
  show(sheet(6, [tab("t1", "Sheet1")]));
  expect(host.querySelector('input[aria-label="Edit A1"]')).toBeNull();
  act(() => grid().focus());
  expect(editor.send).not.toHaveBeenCalled();
});

const tool = (label: string) => host.querySelector<HTMLButtonElement>(`[data-sheet-toolbar] button[aria-label="${label}"]`)!;
const press = (label: string) => act(() => tool(label).click());

it("styles the selected cells and formats their columns from the toolbar", () => {
  show(sheet(5, [{ ...tab("t1", "Sheet1"), formats: { A: { kind: "currency", currency: "USD", decimals: 2 } } }]));
  act(() => grid().focus());
  act(() => { grid().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", shiftKey: true, bubbles: true })); });
  press("Bold");
  expect(editor.send).toHaveBeenLastCalledWith([{ op: "style", tab: "t1", range: "A1:A2", style: { bold: true } }], { base: 5 });
  press("Fewer decimals");
  expect(editor.send).toHaveBeenLastCalledWith([{ op: "format", tab: "t1", columns: "A", format: { kind: "currency", currency: "USD", decimals: 1 } }], { base: 5 });
});

it("undoes with the button and with Ctrl+Z, and shows no tools to a reader", () => {
  show(sheet(5, [tab("t1", "Sheet1")]));
  press("Undo");
  act(() => { grid().dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true })); });
  expect(editor.undo).toHaveBeenCalledTimes(2);
  act(() => { grid().dispatchEvent(new KeyboardEvent("keydown", { key: "Z", ctrlKey: true, shiftKey: true, bubbles: true })); });
  expect(editor.redo).toHaveBeenCalledTimes(1);
  expect(tool("Redo").disabled).toBe(true);
  act(() => root.render(createElement(SheetBody, { sheet: sheet(5, [tab("t1", "Sheet1")]), editor, canWrite: false })));
  expect(host.querySelector("[data-sheet-toolbar]")).toBeNull();
});

it("shows the sum, average and count of the selected cells", () => {
  const cells = { A1: { v: "2", seq: 1, by }, A2: { v: "=A1*3", seq: 1, by }, B1: { v: "x", seq: 1, by } };
  show(sheet(5, [{ ...tab("t1", "Sheet1"), cells }]));
  expect(host.querySelector("[data-sheet-summary]")).toBeNull();
  for (const name of ["ArrowDown", "ArrowRight"]) act(() => { grid().dispatchEvent(new KeyboardEvent("keydown", { key: name, shiftKey: true, bubbles: true })); });
  expect(host.querySelector("[data-sheet-summary]")!.textContent).toBe("Sum 8Average 4Count 3");
});

it("keeps every letter of a word typed fast into a cell", () => {
  show(sheet(5, [tab("t1", "Sheet1")]));
  act(() => grid().focus());
  grid().dispatchEvent(new KeyboardEvent("keydown", { key: "R", bubbles: true, cancelable: true }));
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Edit A1");
});

it("selects a block by dragging over it", () => {
  show(sheet(5, [tab("t1", "Sheet1")]));
  const at = (address: string) => host.querySelector(`[data-cell="${address}"]`)!;
  act(() => { at("A1").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })); });
  act(() => { at("B3").dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); });
  act(() => { window.dispatchEvent(new PointerEvent("pointerup")); });
  act(() => { at("C4").dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); });
  key(grid(), "Delete");
  expect(editor.send).toHaveBeenLastCalledWith([{ op: "clear", tab: "t1", range: "A1:B3" }], { base: 5 });
});

it("saves an edit that is open in the bar before Undo, and opens none just by clicking there", () => {
  show(sheet(5, [tab("t1", "Sheet1")]));
  const bar = host.querySelector<HTMLInputElement>("[data-sheet-formula]")!, undo = host.querySelector<HTMLButtonElement>('button[aria-label="Undo"]')!;
  const order: string[] = [];
  vi.mocked(editor.send).mockImplementation(async () => { order.push("save"); return true; });
  vi.mocked(editor.undo).mockImplementation(() => { order.push("undo"); });
  act(() => bar.focus());
  act(() => undo.click());
  expect(order).toEqual(["undo"]);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(bar, "y");
    bar.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => undo.click());
  expect(order).toEqual(["undo", "save", "undo"]);
  expect(editor.send).toHaveBeenCalledWith([{ op: "set", tab: "t1", at: "A1", values: [["y"]] }], { base: 5 });
});

it("marks the cells a bot changed after the given change, and says which cells are selected", () => {
  const bot = { kind: "bot", id: "scout" } as const, onSelection = vi.fn();
  const mixed: SheetTab = { ...tab("t1", "Sheet1"), cells: { A1: { v: "x", seq: 4, by: bot }, B1: { v: "y", seq: 6, by: bot }, C1: { v: "z", seq: 6, by } } };
  act(() => root.render(createElement(SheetBody, { sheet: sheet(6, [mixed]), editor, canWrite: true, since: 5, onSelection })));
  expect([...host.querySelectorAll("[data-changed]")].map((cell) => cell.getAttribute("data-cell"))).toEqual(["B1"]);
  act(() => { host.querySelector('[data-cell="B2"]')!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 })); });
  act(() => { host.querySelector('[data-cell="C3"]')!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, shiftKey: true })); });
  expect(onSelection.mock.calls.map(([one]) => one)).toEqual([{ tab: "t1", range: "A1:A1" }, { tab: "t1", range: "B2:B2" }, { tab: "t1", range: "B2:C3" }]);
});

it("steps through the cells a bot changed, in every tab, and round again", () => {
  const bot = { kind: "bot", id: "scout" } as const, onSelection = vi.fn(), ref = createRef<SheetHandle>();
  const wrote = (v: string) => ({ v, seq: 6, by: bot });
  const tabs: SheetTab[] = [
    { ...tab("t1", "Sheet1"), rows: 900, cells: { A1: wrote("x"), B700: wrote("y"), A700: wrote("z"), C3: { v: "mine", seq: 6, by }, D3: { v: "old", seq: 4, by: bot } } },
    tab("t2", "Costs"), { ...tab("t3", "Rates"), cells: { B2: wrote("r") } },
  ];
  const render = (since?: number) => act(() => root.render(createElement(SheetBody, { sheet: sheet(6, tabs), editor, canWrite: true, since, onSelection, ref })));
  const step = (direction: 1 | -1) => { act(() => ref.current!.stepChange(direction)); const { tab: at, range } = onSelection.mock.lastCall![0]; return `${at}!${range}`; };
  render(5);
  expect([step(1), step(1), step(1), step(1), step(1)]).toEqual(["t1!A1:A1", "t1!A700:A700", "t1!B700:B700", "t3!B2:B2", "t1!A1:A1"]);
  expect([step(-1), step(-1)]).toEqual(["t3!B2:B2", "t1!B700:B700"]);
  render(6);
  expect(step(1)).toBe("t1!B700:B700");
});

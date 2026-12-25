// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { cellAddress, type SheetState, type SheetTab } from "../../../shared/sheet";
import type { SheetEditor } from "./use-sheet-editor";

vi.mock("@tanstack/react-virtual", () => ({
  defaultRangeExtractor: () => [],
  useVirtualizer: ({ count, horizontal }: { count: number; horizontal?: boolean }) => {
    const size = horizontal ? 104 : 28;
    const items = Array.from({ length: Math.min(count, 8) }, (_, index) => ({ index, key: index, start: index * size, size, end: (index + 1) * size, lane: 0 }));
    return { getVirtualItems: () => items, getTotalSize: () => count * size, scrollToIndex: () => {}, measure: () => {}, scrollOffset: 0 };
  },
}));
const { SheetBody } = await import("./SheetBody");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const by = { kind: "person", id: "p" } as const;
const ROWS = [["Item", "Kind", "Price"], ["Tea", "drink", "4"], ["Milk", "drink", "3"], ["Bread", "food", "2"], ["Cola", "drink", "5"]];
const tab: SheetTab = { id: "t1", name: "Sheet1", rows: 20, columns: 6, seq: 1, by,
  cells: Object.fromEntries(ROWS.flatMap((row, r) => row.map((v, c) => [cellAddress({ row: r, col: c }), { v, seq: 1, by }]))) };
const sheet = (one: SheetTab = tab) => ({ id: "sht_0123456789abcdef", threadId: "t", title: "S", seq: 5, tabs: [one], createdBy: by, createdAt: 0, updatedAt: 0 }) as unknown as SheetState;

let host: HTMLDivElement;
let root: Root;
let editor: SheetEditor;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  editor = { send: vi.fn(async () => true), pendingValue: () => undefined, version: 0, undo: vi.fn(), redo: vi.fn() } as unknown as SheetEditor;
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const show = (one = tab, canWrite = true) => act(() => root.render(createElement(SheetBody, { sheet: sheet(one), editor, canWrite })));
const cell = (at: string) => host.querySelector(`[data-cell="${at}"]`)!;
const press = (at: string, shiftKey = false) => act(() => { cell(at).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, shiftKey })); });
const click = (target: Element) => act(() => (target as HTMLElement).click());
const named = (role: string, name: string) => [...host.querySelectorAll(role)].find((one) => one.getAttribute("aria-label") === name || one.textContent === name)!;
const key = (name: string) => act(() => { host.querySelector("[data-sheet-grid]")!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
const rowsShown = () => [...host.querySelectorAll("[data-row]")].map((row) => Number(row.getAttribute("data-row")));
const hideFood = () => {
  press("B3");
  click(named("button", "Filter"));
  click([...host.querySelectorAll("[data-sheet-filter] label")].find((label) => label.textContent!.startsWith("food"))!.querySelector("input")!);
};

it("sorts the table around the cell by its column, without its header", () => {
  show();
  press("C3");
  click(named("button", "Sort"));
  click(named('[role="menuitem"]', "Largest first, Z to A"));
  expect(editor.send).toHaveBeenCalledWith([{ op: "sort", tab: "t1", range: "A2:C5", by: "C", order: "desc" }], { base: 5 });
});

it("shows only the rows a filter picks, and keeps their numbers", () => {
  show();
  hideFood();
  expect(rowsShown()).toEqual([1, 2, 3, 5, 6, 7, 8, 9]);
  expect(host.querySelector("[data-sheet-filtered]")!.textContent).toContain("3 of 4 rows shown");
  expect(editor.send).not.toHaveBeenCalled();
  click(named("button", "Show all rows"));
  expect(rowsShown()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
});

it("tells the pane around it while a filter hides rows, on a tab that doesn't show too", () => {
  const second = { ...tab, id: "t2", name: "Second" }, onFilter = vi.fn();
  act(() => root.render(createElement(SheetBody, { sheet: { ...sheet(), tabs: [tab, second] }, editor, canWrite: true, onFilter })));
  hideFood();
  expect(onFilter).toHaveBeenLastCalledWith(true);
  act(() => host.querySelector<HTMLButtonElement>('[data-sheet-tab="t2"]')!.click());
  expect(host.querySelector("[data-sheet-filtered]")).toBeNull();
  expect(onFilter).toHaveBeenLastCalledWith(true);
  act(() => host.querySelector<HTMLButtonElement>('[data-sheet-tab="t1"]')!.click());
  click(named("button", "Show all rows"));
  expect(onFilter).toHaveBeenLastCalledWith(false);
});

it("ends a filter when a column is added or removed, since its letter may name another one", () => {
  show();
  hideFood();
  show({ ...tab, columns: 7 });
  expect(rowsShown()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect(host.querySelector("[data-sheet-filtered]")).toBeNull();
});

it("keeps a last row of totals out of the filter, and shows a typed date as the date", () => {
  show({ ...tab, cells: { ...tab.cells, A6: { v: "Sum", seq: 1, by }, C6: { v: "=SUM(C2:C5)", seq: 1, by }, D2: { v: "2026-12-24", seq: 1, by } } });
  expect(cell("D2").textContent).toBe("2026-12-24");
  hideFood();
  expect(host.querySelector("[data-sheet-filter]")!.textContent).not.toContain("Empty");
  expect(rowsShown()).toEqual([1, 2, 3, 5, 6, 7, 8, 9]);
  expect(host.querySelector("[data-sheet-filtered]")!.textContent).toContain("3 of 4 rows shown");
});

it("changes only the rows that show, and moves past the hidden ones", () => {
  show();
  hideFood();
  press("A3");
  press("A5", true);
  act(() => (host.querySelector("[data-sheet-grid]") as HTMLElement).focus());
  key("Delete");
  expect(editor.send).toHaveBeenLastCalledWith([{ op: "set", tab: "t1", cells: { A3: "", A5: "" } }], { base: 5 });
  click(named("button", "Bold"));
  expect(editor.send).toHaveBeenLastCalledWith([{ op: "style", tab: "t1", cells: { A3: { bold: true }, A5: { bold: true } } }], { base: 5 });
  press("A3");
  key("ArrowDown");
  expect(host.querySelector("[data-sheet-address]")!.textContent).toBe("A5");
});

it("lets someone who only reads filter, and nothing else", () => {
  show(tab, false);
  expect(named("button", "Filter")).toBeDefined();
  expect(named("button", "Sort")).toBeUndefined();
  hideFood();
  expect(rowsShown()).not.toContain(4);
});

it("keeps the first row in view, and lets it go again", () => {
  show();
  const pick = () => { click(named("button", "Keep in view")); click(named('[role="menuitemradio"]', "First row")); };
  pick();
  expect(editor.send).toHaveBeenLastCalledWith([{ op: "freeze", tab: "t1", rows: 1 }], { base: 5 });
  show({ ...tab, frozen: { rows: 1 } });
  pick();
  expect(editor.send).toHaveBeenLastCalledWith([{ op: "freeze", tab: "t1", rows: 0 }], { base: 5 });
});

// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { SheetState, SheetTab } from "../../../shared/sheet";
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
  editor = { send: vi.fn(async () => true), pendingValue: () => undefined, version: 0, saving: false, note: null, clearNote: () => {} } as unknown as SheetEditor;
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

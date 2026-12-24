// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { SheetState, SheetTab } from "../../../shared/sheet";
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
const sheetOf = (cells: Record<string, string>): SheetState => ({ id: "sht_0123456789abcdef", threadId: "t", title: "Prices", seq: 5, createdBy: by, createdAt: 0, updatedAt: 0, tabCount: 1,
  tabs: [{ id: "t1", name: "Sheet1", rows: 20, columns: 6, seq: 1, by, formats: { B: { kind: "currency", currency: "USD", decimals: 0 } }, cells: Object.fromEntries(Object.entries(cells).map(([at, v]) => [at, { v, seq: 1, by }])) } satisfies SheetTab] });
const PRICES = { A1: "Price", B2: "240", B3: "190", B4: "150" };

let host: HTMLDivElement;
let root: Root;
let editor: SheetEditor & { undoesDelete: boolean };
const onAsk = vi.fn();
beforeEach(() => {
  onAsk.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  editor = { send: vi.fn(async () => true), pendingValue: () => undefined, version: 0, undo: vi.fn(), redo: vi.fn(), undoesDelete: false } as unknown as typeof editor;
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const show = (cells: Record<string, string> = PRICES) => act(() => root.render(createElement(SheetBody, { sheet: sheetOf(cells), editor, canWrite: true, onAsk })));
const pointer = (at: string, type = "pointerdown") => act(() => {
  const cell = host.querySelector(`[data-cell="${at}"]`)!;
  cell.dispatchEvent(new PointerEvent(type === "pointerenter" ? "pointerover" : type, { bubbles: true, button: 0, cancelable: true }));
});
const field = () => host.querySelector<HTMLInputElement>('input[aria-label^="Edit "]')!;
const type = (text: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
  field().setSelectionRange(text.length, text.length);
  field().dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (target: Element, name: string) => act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
const start = (at: string, text: string) => {
  pointer(at);
  key(host.querySelector("[data-sheet-grid]")!, "=");
  type(text);
};
const hint = () => host.querySelector("[data-formula-hint]")?.textContent ?? null;
const click = (name: string) => act(() => [...host.querySelectorAll("button")].find((button) => button.textContent === name || button.getAttribute("aria-label") === name)!.click());

it("finishes a function's name, takes cells from the grid, and shows the result while typing", () => {
  show();
  start("B5", "=mi");
  expect(hint()).toContain("MIN");
  key(field(), "ArrowDown");
  key(field(), "ArrowUp");
  key(field(), "Tab");
  expect(field().value).toBe("=MIN(");
  expect(hint()).toContain("The smallest number in the cells you pick.");
  pointer("B2");
  pointer("B4", "pointerenter");
  expect(field().value).toBe("=MIN(B2:B4");
  expect(hint()).toContain("Now$150");
  act(() => { window.dispatchEvent(new PointerEvent("pointerup")); });
  // Another cell takes the place of the one just picked.
  pointer("B3");
  expect(field().value).toBe("=MIN(B3");
  key(field(), "Enter");
  expect(editor.send).toHaveBeenCalledWith([{ op: "set", tab: "t1", at: "B5", values: [["=MIN(B3)"]] }], { base: 5 });
});

it("saves the cell when another is clicked where none fits", () => {
  show();
  start("B5", "=B2");
  pointer("A3");
  expect(field()).toBeNull();
  expect(editor.send).toHaveBeenCalledWith([{ op: "set", tab: "t1", at: "B5", values: [["=B2"]] }], { base: 5 });
});

it("starts a total over the numbers above from the Function tool", () => {
  show();
  pointer("B5");
  click("Function");
  click("Sum");
  expect(field().value).toBe("=SUM(B2:B4");
  expect(hint()).toContain("Now$580");
});

it("says in words what an error is, and offers Undo for a deleted cell", () => {
  editor.undoesDelete = true;
  show({ ...PRICES, C2: "=B2*#REF!", C3: "=C2+1", D2: "=1/0" });
  pointer("C2");
  const card = () => host.querySelector("[data-cell-error]");
  expect(card()!.textContent).toContain("This formula lost a cell");
  click("Undo the delete");
  expect(editor.undo).toHaveBeenCalled();
  click("Ask the bot");
  expect(onAsk).toHaveBeenCalledWith('Cell C2 of the sheet "Prices" shows #REF!. Find out why and fix it.');
  pointer("C3");
  expect(card()!.textContent).toContain("The error comes from cell C2");
  click("Go to C2");
  expect(host.querySelector("[data-sheet-address]")!.textContent).toBe("C2");
  pointer("D2");
  expect(card()!.textContent).toContain("This divides by zero");
  key(host.querySelector("[data-sheet-grid]")!, "Escape");
  expect(card()).toBeNull();
});

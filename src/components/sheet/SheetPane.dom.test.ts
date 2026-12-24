// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { SheetState } from "../../../shared/sheet";

const by = { kind: "person", id: "p" } as const;
const bot = { kind: "bot", id: "scout" } as const;
const tab = (id: string, name: string, changed: string) => ({ id, name, rows: 400, columns: 6, seq: 1, by, cells: { A1: { v: "x", seq: 1, by }, [changed]: { v: "y", seq: 6, by: bot } } });
const shown = { id: "sht_0123456789abcdef", threadId: "t", title: "Costs", seq: 6, tabs: [tab("t1", "Sheet1", "C300"), tab("t2", "March", "B2")], createdBy: by, createdAt: 0, updatedAt: 0 } as unknown as SheetState;

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count, horizontal }: { count: number; horizontal?: boolean }) => {
    const size = horizontal ? 104 : 28;
    const items = Array.from({ length: Math.min(count, 8) }, (_, index) => ({ index, key: index, start: index * size, size, end: (index + 1) * size, lane: 0 }));
    return { getVirtualItems: () => items, getTotalSize: () => count * size, scrollToIndex: () => {}, measure: () => {}, scrollOffset: 0 };
  },
}));
vi.mock("@/state/sheets", async (importOriginal) => ({ ...await importOriginal<object>(), useSheet: () => ({ view: { status: "ready", sheet: shown }, replace: () => {}, reload: () => {} }) }));
vi.mock("../page/PageBar", () => ({ PageBar: () => null }));
let step: ((by: 1 | -1) => void) | undefined;
vi.mock("../page/PageChangeBar", () => ({ PageChangeBar: (props: { onStep?: (by: 1 | -1) => void }) => { step = props.onStep; return null; } }));
vi.mock("../page/use-page-changes", () => ({ usePageChanges: () => ({ since: 5 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { SheetPane } = await import("./SheetPane");
const { openPageFor } = await import("@/lib/open-page");

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(SheetPane, { threadId: "t", sheetId: shown.id, canWrite: true, onClose: () => {} })));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const press = (cell: string, shiftKey = false) => act(() => { host.querySelector(`[data-cell="${cell}"]`)!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, shiftKey })); });
const selected = () => openPageFor("t")?.sheet?.selected;

it("tells the bot about cells only after the person picks some, and starts again on another tab", () => {
  expect(openPageFor("t")?.sheet?.sheetId).toBe(shown.id);
  expect(selected()).toBeUndefined();
  press("B2");
  expect(selected()).toEqual({ tab: "t1", range: "B2" });
  press("C3", true);
  expect(selected()).toEqual({ tab: "t1", range: "B2:C3" });
  act(() => host.querySelector<HTMLButtonElement>('[data-sheet-tab="t2"]')!.click());
  expect(selected()).toBeUndefined();
});

it("goes with the bar's arrows to a changed cell that is far out of view, then to the next tab", () => {
  act(() => step!(1));
  expect(selected()).toEqual({ tab: "t1", range: "C300" });
  act(() => step!(1));
  expect(host.querySelector('[data-sheet-tab="t2"]')!.getAttribute("aria-selected")).toBe("true");
});

// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { applySheetOps } from "../../../server/sheets/ops";
import { createEvaluator } from "../../../shared/sheet-formula";
import type { SheetOp, SheetState } from "../../../shared/sheet";
import type { SheetEditor } from "./use-sheet-editor";

const ask = vi.fn(), openFile = vi.fn();
vi.mock("../page/use-page-ask", () => ({ usePageAsk: () => ask }));
vi.mock("@/state/sheets", () => ({ openFileInSheet: (...args: unknown[]) => openFile(...args), writeSheet: vi.fn() }));
const { SheetBody } = await import("./SheetBody");
const { START_IDS, startOps } = await import("./sheet-starts");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const by = { kind: "person", id: "p" } as const;
const sheet = (seq = 0) => ({ id: "sht_0123456789abcdef", threadId: "t", title: "Untitled sheet", seq, tabs: [{ id: "t1", name: "Sheet1", rows: 100, columns: 26, cells: {}, seq: 0, by }] }) as unknown as SheetState;
let host: HTMLDivElement;
let root: Root;
let editor: SheetEditor;
beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  editor = { send: vi.fn(async () => true), pendingValue: () => undefined, version: 0, undo: vi.fn(), redo: vi.fn() } as unknown as SheetEditor;
});
afterEach(() => { act(() => root.unmount()); host.remove(); });
const show = (seq = 0, canWrite = true) => act(() => root.render(createElement(SheetBody, { sheet: sheet(seq), editor, canWrite })));
const start = () => host.querySelector("[data-sheet-start]"), grid = () => host.querySelector("[data-sheet-grid]");
const press = (name: string) => act(() => [...host.querySelectorAll("button")].find((one) => one.textContent!.startsWith(name))!.click());

it("asks what a new sheet is for, and shows the grid for one that was changed or can only be read", () => {
  show();
  expect([start() !== null, grid()]).toEqual([true, null]);
  press("Start with an empty grid");
  expect([start(), grid() !== null]).toEqual([null, true]);
  act(() => root.unmount());
  root = createRoot(host);
  show(1);
  expect(start()).toBeNull();
  act(() => root.unmount());
  root = createRoot(host);
  show(0, false);
  expect(start()).toBeNull();
});

it("lays out a ready start as one change", () => {
  show();
  press("Budget");
  expect(editor.send).toHaveBeenCalledWith(startOps("budget", "t1"), { base: 0, title: "Budget" });
  for (const id of START_IDS) {
    const made = applySheetOps(sheet().tabs, startOps(id, "t1") as SheetOp[], { author: by, seq: 1, base: 0, current: 0, newTabId: () => "t2" });
    if (!made.ok) throw new Error(JSON.stringify(made.refused));
    expect(made.tabs[0]!.frozen?.rows).toBe(1);
    if (id === "budget") expect(createEvaluator(made.tabs).value("t1", "D7")).toBe(0);
  }
});

it("says what is wrong with a file and stays, until one opens", async () => {
  show();
  const pick = (name: string) => act(async () => {
    const field = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(field, "files", { value: [new File(["x"], name)], configurable: true });
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
  openFile.mockResolvedValueOnce("file_old_or_locked");
  await pick("old.xls");
  expect(host.querySelector('[role="alert"]')!.textContent).toContain("Save it as .xlsx without a password");
  openFile.mockResolvedValueOnce(null);
  await pick("new.xlsx");
  expect([openFile.mock.calls[1]![0], start()]).toEqual(["sht_0123456789abcdef", null]);
});

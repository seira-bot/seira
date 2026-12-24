// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { SheetCardData } from "../../../shared/sheet";
import type { Message } from "@/state/store";

const undoSheetWrite = vi.hoisted(() => vi.fn());
vi.mock("@/state/sheets", () => ({ undoSheetWrite }));
vi.mock("@/lib/sheet-open", () => ({ openSheet: vi.fn() }));
const { SheetCard } = await import("./SheetCard");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  undoSheetWrite.mockReset();
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

const show = (card: Partial<SheetCardData>, viewOnly = false) => act(() => root.render(createElement(SheetCard, {
  threadId: "t", viewOnly, message: { id: "m", role: "bot", sheetCard: { sheetId: "sht_0123456789abcdef", title: "Prices", seq: 2, cells: 4, shape: 0, ...card } } as unknown as Message,
})));
const buttons = () => [...host.querySelectorAll("button")].map((button) => button.textContent);
const undo = () => act(async () => { [...host.querySelectorAll("button")].find((button) => button.textContent === "Undo")!.click(); });

it("offers Undo only for a change that can be taken back, by someone who may", () => {
  show({ writeId: "shw_1" });
  expect(buttons()).toEqual(["Undo", "Open"]);
  show({});
  expect(buttons()).toEqual(["Open"]);
  show({ writeId: "shw_1" }, true);
  expect(buttons()).toEqual(["Open"]);
  show({ writeId: "shw_1", undone: { restored: 4, skipped: 0 } });
  expect(buttons()).toEqual(["Open"]);
  expect(host.querySelector('[role="status"]')!.textContent).toBe("Undone.");
});

it("says how many cells stayed, or that the change could not be undone", async () => {
  undoSheetWrite.mockRejectedValueOnce(new Error("offline"));
  show({ writeId: "shw_1" });
  await undo();
  expect(host.querySelector('[role="alert"]')!.textContent).toContain("Couldn't undo this change.");
  undoSheetWrite.mockResolvedValueOnce({ restored: 3, skipped: 1 });
  await undo();
  expect(undoSheetWrite).toHaveBeenLastCalledWith("shw_1");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector('[role="status"]')!.textContent).toBe("Undone. Cells that changed since stay as they are: 1.");
  expect(buttons()).toEqual(["Open"]);
});

it("counts one cell and one change as one", () => {
  show({ cells: 1, shape: 1 });
  expect(host.textContent).toContain("1 cell, 1 tab, row or column change");
  expect(host.textContent).not.toMatch(/cells|changes/);
});

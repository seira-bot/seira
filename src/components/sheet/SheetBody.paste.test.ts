import { expect, it } from "vitest";

import { pastedRows } from "./SheetBody";

it("reads pasted text as rows of tab-separated cells, as any spreadsheet copies them", () => {
  expect(pastedRows("Qty\tPrice\r\n2\t3\r\n")).toEqual([["Qty", "Price"], ["2", "3"]]);
  expect(pastedRows("one")).toEqual([["one"]]);
  expect(pastedRows("a\t\tc\n\nd")).toEqual([["a", "", "c"], [""], ["d"]]);
});

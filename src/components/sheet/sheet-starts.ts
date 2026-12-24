import type { SheetOp } from "../../../shared/sheet";
import { t } from "@/lib/i18n";

export const START_IDS = ["budget", "tracker", "compare"] as const;
export type StartId = (typeof START_IDS)[number];

const words = (key: Parameters<typeof t>[0]) => t(key).split(" | ");

/** The changes that lay out a ready start in the empty tab `tab`: a header row that stays in view, and its formulas. */
export function startOps(id: StartId, tab: string): SheetOp[] {
  const head = words(`sheet.start.${id}.head`), last = String.fromCharCode(64 + head.length);
  const ops: SheetOp[] = [];
  if (id === "budget") {
    const items = words("sheet.start.budget.items"), end = items.length + 1;
    ops.push({ op: "set", tab, at: "A1", values: [head, ...items.map((item, i) => [item, "", "", `=B${i + 2}-C${i + 2}`]), [t("sheet.start.budget.total"), ...["B", "C", "D"].map((col) => `=SUM(${col}2:${col}${end})`)]] },
      { op: "format", tab, columns: "B:D", format: { kind: "number", decimals: 0 } },
      { op: "style", tab, range: `A${end + 1}:D${end + 1}`, style: { bold: true } });
  } else if (id === "tracker") {
    const state = t("sheet.start.tracker.state");
    ops.push({ op: "set", tab, at: "A1", values: [head, ...words("sheet.start.tracker.items").map((item) => [item, "", "", state])] },
      { op: "format", tab, columns: "C", format: { kind: "date" } });
  } else ops.push({ op: "set", tab, at: "A1", values: [head, ...words("sheet.start.compare.items").map((item) => [item])] });
  return [...ops, { op: "style", tab, range: `A1:${last}1`, style: { bold: true, fill: "gray" } }, { op: "width", tab, column: "A", width: 200 }, { op: "freeze", tab, rows: 1 }];
}

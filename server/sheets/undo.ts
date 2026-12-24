import { type SheetAuthor, type SheetOp, type SheetStyle, type SheetTab } from "../../shared/sheet.ts";
import { applySheetOps } from "./ops.ts";

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const keysOf = (...maps: Array<Record<string, unknown> | undefined>) => new Set(maps.flatMap((map) => Object.keys(map ?? {})));
const styleKey = (style: SheetStyle | undefined) => (style ? `${style.bold ?? ""}|${style.fill ?? ""}|${style.align ?? ""}` : "");

/** The ops that turn `after` back into what `before` showed: its tabs, cells, formulas, formats, styles, widths and what stays in view.
 * `inverse` is what applySheetOps answered for the change. Null when they can't be made within one write's limits. */
export function undoOps(before: readonly SheetTab[], after: readonly SheetTab[], inverse: readonly SheetOp[], context: { author: SheetAuthor; seq: number }): SheetOp[] | null {
  const ops: SheetOp[] = [...inverse];
  let reached = after;
  if (inverse.length) {
    const applied = applySheetOps(after, inverse, {
      author: context.author, seq: context.seq + 1, base: context.seq, current: context.seq, newTabId: () => "", hadTab: () => true,
    });
    if (!applied.ok) return null;
    reached = applied.tabs;
  }
  for (const was of before) {
    const now = reached.find((tab) => tab.id === was.id);
    if (!now) return null;
    const cells: Record<string, string> = {};
    for (const address of keysOf(was.cells, now.cells)) {
      const v = was.cells[address]?.v ?? "";
      if (v !== (now.cells[address]?.v ?? "")) cells[address] = v;
    }
    if (Object.keys(cells).length) ops.push({ op: "set", tab: was.id, cells });
    const styles: Record<string, SheetStyle | null> = {};
    for (const address of keysOf(was.styles, now.styles)) {
      if (styleKey(was.styles?.[address]) !== styleKey(now.styles?.[address])) styles[address] = was.styles?.[address] ?? null;
    }
    if (Object.keys(styles).length) ops.push({ op: "style", tab: was.id, cells: styles });
    for (const column of keysOf(was.formats, now.formats)) {
      if (!sameJson(was.formats?.[column], now.formats?.[column])) ops.push({ op: "format", tab: was.id, columns: column, format: was.formats?.[column] ?? null });
    }
    for (const column of keysOf(was.widths, now.widths)) {
      if (was.widths?.[column] !== now.widths?.[column]) ops.push({ op: "width", tab: was.id, column, width: was.widths?.[column] ?? null });
    }
    const held = [was.frozen?.rows ?? 0, was.frozen?.columns ?? 0] as const;
    if (held[0] !== (now.frozen?.rows ?? 0) || held[1] !== (now.frozen?.columns ?? 0)) ops.push({ op: "freeze", tab: was.id, rows: held[0], columns: held[1] });
  }
  return ops;
}

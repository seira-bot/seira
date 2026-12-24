import { FORMULA_FUNCTIONS, formulaParses, formulaParts, literalValue, type FormulaPart } from "../../../shared/sheet-formula";
import { cellAddress, parseCellRange, type CellPosition, type SheetTab } from "../../../shared/sheet";
import type { CellBox } from "./sheet-summary";

export type FunctionName = (typeof FORMULA_FUNCTIONS)[number];
export interface FormulaHint {
  /** Functions whose name starts with the word before the caret, and where that word starts. */
  names: FunctionName[];
  from: number;
  /** The function whose brackets the caret is in, and which of its parts, from 0. */
  call: { name: FunctionName; arg: number } | null;
  /** Whether a cell picked now goes in at the caret. */
  takesCell: boolean;
}

const NAMES_SHOWN = 6;
const known = (name: string): name is FunctionName => (FORMULA_FUNCTIONS as readonly string[]).includes(name);
const NOTHING: FormulaHint = { names: [], from: 0, call: null, takesCell: false };

/** What helps at the caret of a formula being typed. */
export function hintAt(text: string, caret: number): FormulaHint {
  const before = text.startsWith("=") ? text.slice(0, caret) : "";
  const whole = before && formulaParts(before);
  // A text or a tab name still being typed has no closing quote yet.
  const parts = before && (whole || formulaParts(`${before}"`));
  if (!parts) return NOTHING;
  const stack: Array<{ name: string | null; arg: number }> = [];
  parts.forEach((part, i) => {
    if (part.kind === "(") stack.push({ name: parts[i - 1]?.kind === "fn" ? parts[i - 1]!.text.toUpperCase() : null, arg: 0 });
    else if (part.kind === ")") stack.pop();
    else if (part.kind === "," && stack.length) stack.at(-1)!.arg++;
  });
  const inside = stack.findLast((one) => one.name !== null && known(one.name));
  const solid = parts.filter((part) => part.kind !== "ws"), last = solid.at(-1);
  const typing = parts.at(-1)?.kind === "name" && !/^[A-Za-z0-9_.(]/.test(text.slice(caret)) ? parts.at(-1)! : null;
  const word = typing?.text.toUpperCase() ?? "";
  return {
    names: typing ? FORMULA_FUNCTIONS.filter((name) => name.startsWith(word)).slice(0, NAMES_SHOWN) : [],
    from: typing?.start ?? 0,
    call: inside ? { name: inside.name as FunctionName, arg: inside.arg } : null,
    takesCell: Boolean(whole) && (!last || last.kind === "(" || last.kind === "," || (last.kind === "op" && last.text !== "%")),
  };
}

/** The formula with the brackets it still needs at its end, when that makes it one that can be read. */
export function closed(text: string): string {
  const parts = formulaParts(text);
  if (!parts || formulaParses(text)) return text;
  const open = parts.reduce((n, part) => n + (part.kind === "(" ? 1 : part.kind === ")" ? -1 : 0), 0);
  const whole = open > 0 ? text + ")".repeat(open) : text;
  return formulaParses(whole) ? whole : text;
}

const refsOf = (text: string): FormulaPart[] => formulaParts(text)?.filter((part) => part.kind === "ref") ?? [];

/** The cells of `tab` that a formula written in the tab `here` uses. */
export function usedBoxes(text: string, here: Pick<SheetTab, "id">, tab: Pick<SheetTab, "id" | "name" | "rows">): CellBox[] {
  return refsOf(text).flatMap((part) => {
    if (part.sheet == null ? here.id !== tab.id : part.sheet.toLowerCase() !== tab.name.toLowerCase()) return [];
    const range = parseCellRange(part.body!.replace(/\$/g, ""), tab.rows);
    return range ? [{ top: range.from.row, bottom: range.to.row, left: range.from.col, right: range.to.col }] : [];
  });
}

/** The cells next to `at` that a total there would add: the numbers right above it, or else right before it. */
export function numbersBeside(tab: Pick<SheetTab, "cells">, at: CellPosition): string | null {
  const isNumber = (p: CellPosition) => {
    const raw = tab.cells[cellAddress(p)]?.v ?? "";
    return raw !== "" && (raw.startsWith("=") || typeof literalValue(raw) === "number");
  };
  let top = at.row, left = at.col;
  while (top > 0 && isNumber({ row: top - 1, col: at.col })) top--;
  if (top < at.row) return `${cellAddress({ row: top, col: at.col })}:${cellAddress({ row: at.row - 1, col: at.col })}`;
  while (left > 0 && isNumber({ row: at.row, col: left - 1 })) left--;
  return left < at.col ? `${cellAddress({ row: at.row, col: left })}:${cellAddress({ row: at.row, col: at.col - 1 })}` : null;
}

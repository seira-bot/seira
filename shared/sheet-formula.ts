import { cellAddress, columnIndex, columnName, parseCellAddress, type CellPosition, type SheetTab } from "./sheet.ts";

// Formulas of a sheet: a small parser and evaluator, the same on the server (what a bot reads) and in the app (what the
// person sees). Every evaluation has a step budget, so a formula can't hold the server or the page.

export class FormulaError {
  readonly code: "#DIV/0!" | "#VALUE!" | "#REF!" | "#NAME?" | "#N/A" | "#NUM!" | "#ERROR!";
  constructor(code: FormulaError["code"]) { this.code = code; }
  toString() { return this.code; }
}
export type CellValue = number | string | boolean | null | FormulaError;

const MAX_FORMULA = 4_000;
/** The longest text a formula may make, as in Excel. */
export const MAX_TEXT = 32_767;
/** How deeply one formula may nest. */
const MAX_NESTING = 64;
/** Cells and steps one evaluator may visit before every further formula answers #NUM!. */
export const STEP_BUDGET = 3_000_000;
/** How deep one formula may reach through others, in cells and in nested parts of formulas, before the chain is
 * computed from its far end first. */
const DEPTH = 200;
const FRAMES = 300;

type RefNode = { k: "ref"; sheet: string | null; from: CellPosition | { col: number; row: null }; to: CellPosition | { col: number; row: null } | null };
type Node =
  | { k: "num"; v: number } | { k: "str"; v: string } | { k: "bool"; v: boolean } | { k: "err"; v: FormulaError }
  | RefNode | { k: "fn"; name: string; args: Node[] } | { k: "bin"; op: string; a: Node; b: Node } | { k: "neg"; a: Node } | { k: "pct"; a: Node };

type Token =
  | { t: "num"; v: number; s: string } | { t: "str"; v: string; s: string } | { t: "ref"; s: string; sheet: string | null; body: string }
  | { t: "fn"; v: string; s: string } | { t: "name"; v: string; s: string } | { t: "err"; v: string; s: string }
  | { t: "op"; v: string; s: string } | { t: "("; s: string } | { t: ")"; s: string } | { t: ","; s: string } | { t: "ws"; s: string };

const CELL = String.raw`\$?[A-Za-z]{1,3}\$?[0-9]{1,7}`;
const COLUMN = String.raw`\$?[A-Za-z]{1,3}`;
const SHEET_PREFIX = String.raw`(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_.]*))!`;
const REF = new RegExp(String.raw`(?:${SHEET_PREFIX})?((?:${CELL})(?::${CELL})?|${COLUMN}:${COLUMN})(?![A-Za-z0-9_(])`, "y");
const WS = /\s+/y;
const STR = /"((?:[^"]|"")*)"/y;
const ERR = /#(?:DIV\/0!|VALUE!|REF!|NAME\?|N\/A|NUM!|ERROR!)/iy;
const NUM = /(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][-+]?[0-9]+)?/y;
const FN = /([A-Za-z_][A-Za-z0-9_.]*)\s*\(/y;
const NAME = /[A-Za-z_][A-Za-z0-9_.]*/y;
const OP = /<>|<=|>=|[-+*/^&=<>%]/y;

/** Each pattern tried where the last token ended, so a long formula is read in one pass. */
function tokenize(text: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  const at = (pattern: RegExp) => {
    pattern.lastIndex = i;
    return pattern.exec(text);
  };
  while (i < text.length) {
    let m: RegExpExecArray | null;
    if ((m = at(WS))) tokens.push({ t: "ws", s: m[0] });
    else if ((m = at(STR))) tokens.push({ t: "str", v: m[1]!.replace(/""/g, '"'), s: m[0] });
    else if ((m = at(ERR))) tokens.push({ t: "err", v: m[0].toUpperCase(), s: m[0] });
    else if ((m = at(NUM))) tokens.push({ t: "num", v: Number(m[0]), s: m[0] });
    else if ((m = at(FN)) && !at(REF)) {
      tokens.push({ t: "fn", v: m[1]!.toUpperCase(), s: m[1]! });
      i += m[1]!.length;
      continue;
    } else if ((m = at(REF))) tokens.push({ t: "ref", s: m[0], sheet: m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2] ?? null, body: m[3]! });
    else if ((m = at(NAME))) tokens.push({ t: "name", v: m[0].toUpperCase(), s: m[0] });
    else if ((m = at(OP))) tokens.push({ t: "op", v: m[0], s: m[0] });
    else if (text[i] === "(" || text[i] === ")") tokens.push({ t: text[i] as "(" | ")", s: text[i]! });
    else if (text[i] === "," || text[i] === ";") tokens.push({ t: ",", s: text[i]! });
    else return null;
    i += tokens.at(-1)!.s.length;
  }
  return tokens;
}

function refEnd(text: string): CellPosition | { col: number; row: null } {
  const cell = parseCellAddress(text);
  return cell ?? { col: columnIndex(text.replace(/\$/g, ""))!, row: null };
}

const BINARY: Record<string, number> = { "=": 1, "<>": 1, "<": 1, ">": 1, "<=": 1, ">=": 1, "&": 2, "+": 3, "-": 3, "*": 4, "/": 4, "^": 5 };

function parse(text: string): Node | FormulaError {
  if (text.length > MAX_FORMULA) return new FormulaError("#ERROR!");
  const tokens = tokenize(text)?.filter((token) => token.t !== "ws");
  if (!tokens) return new FormulaError("#ERROR!");
  let i = 0, nesting = 0;
  const peek = () => tokens[i];
  const primary = (): Node => {
    const token = tokens[i++];
    if (!token) throw new FormulaError("#ERROR!");
    switch (token.t) {
      case "num": return { k: "num", v: token.v };
      case "str": return { k: "str", v: token.v };
      case "err": return { k: "err", v: new FormulaError(token.v as FormulaError["code"]) };
      case "name": return token.v === "TRUE" || token.v === "FALSE" ? { k: "bool", v: token.v === "TRUE" } : { k: "err", v: new FormulaError("#NAME?") };
      case "ref": {
        const [a, b] = token.body.split(":");
        return { k: "ref", sheet: token.sheet, from: refEnd(a!), to: b === undefined ? null : refEnd(b) };
      }
      case "fn": {
        if (tokens[i++]?.t !== "(") throw new FormulaError("#ERROR!");
        const args: Node[] = [];
        if (peek()?.t !== ")") {
          for (;;) {
            args.push(peek()?.t === "," || peek()?.t === ")" ? { k: "str", v: "" } : expression(0));
            if (peek()?.t === ",") { i++; continue; }
            break;
          }
        }
        if (tokens[i++]?.t !== ")") throw new FormulaError("#ERROR!");
        return { k: "fn", name: token.v, args };
      }
      case "(": {
        const inner = expression(0);
        if (tokens[i++]?.t !== ")") throw new FormulaError("#ERROR!");
        return inner;
      }
      case "op":
        if (token.v === "-") return { k: "neg", a: expression(5.5) };
        if (token.v === "+") return expression(5.5);
        throw new FormulaError("#ERROR!");
      default: throw new FormulaError("#ERROR!");
    }
  };
  const expression = (min: number): Node => {
    if (++nesting > MAX_NESTING) throw new FormulaError("#ERROR!");
    try {
      return binary(min);
    } finally {
      nesting--;
    }
  };
  const binary = (min: number): Node => {
    let left = primary();
    for (;;) {
      const token = peek();
      if (token?.t === "op" && token.v === "%") { i++; left = { k: "pct", a: left }; continue; }
      if (token?.t !== "op" || !(token.v in BINARY)) return left;
      const power = BINARY[token.v]!;
      if (power <= min) return left;
      i++;
      // ^ is right-associative; the rest go left to right.
      left = { k: "bin", op: token.v, a: left, b: expression(token.v === "^" ? power - 0.5 : power) };
    }
  };
  try {
    const node = expression(0);
    if (i !== tokens.length) return new FormulaError("#ERROR!");
    return node;
  } catch (error) {
    if (error instanceof FormulaError) return error;
    if (error instanceof RangeError) return new FormulaError("#ERROR!");
    throw error;
  }
}

const EPOCH = 25_569;
const DAY_MS = 86_400_000;
export const dateSerial = (year: number, month: number, day: number) => Date.UTC(year, month - 1, day) / DAY_MS + EPOCH;
export const serialDate = (serial: number) => new Date(Math.round((serial - EPOCH) * DAY_MS));

const NUMBER = /^[-+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][-+]?[0-9]+)?$/;
const ISO_DATE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;

/** A number from typed text, or null: "12", "-3.5", "1e3", "12%", or an ISO date "2026-12-24" as its date serial. */
export function numberFrom(text: string): number | null {
  const trimmed = text.trim();
  if (NUMBER.test(trimmed)) return Number(trimmed);
  if (trimmed.endsWith("%") && NUMBER.test(trimmed.slice(0, -1).trim())) return Number(trimmed.slice(0, -1).trim()) / 100;
  const date = ISO_DATE.exec(trimmed);
  if (date) {
    const [year, month, day] = [Number(date[1]), Number(date[2]), Number(date[3])];
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return dateSerial(year, month, day);
  }
  return null;
}

/** What a cell that holds no formula is worth: blank, a number, true/false, or text. A leading ' keeps it text. */
export function literalValue(raw: string): CellValue {
  if (raw === "") return null;
  if (raw.startsWith("'")) return raw.slice(1);
  const number = numberFrom(raw);
  if (number !== null) return number;
  const upper = raw.trim().toUpperCase();
  if (upper === "TRUE" || upper === "FALSE") return upper === "TRUE";
  return raw;
}

export const isFormula = (raw: string) => raw.length > 1 && raw.startsWith("=");

/** A number as a sheet shows it without a format: up to 15 significant digits, no trailing zeros. */
export function generalNumber(value: number): string {
  if (Number.isInteger(value) && Math.abs(value) < 1e15) return String(value);
  return String(Number(value.toPrecision(15)));
}

export function valueText(value: CellValue): string {
  if (value === null) return "";
  if (value instanceof FormulaError) return value.code;
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number") return generalNumber(value);
  return value;
}

type Tab = Pick<SheetTab, "id" | "name" | "rows" | "columns" | "cells">;
interface Area { tab: Tab; r1: number; c1: number; r2: number; c2: number }

class Deep {
  readonly key: string;
  constructor(key: string) { this.key = key; }
}
class OutOfSteps {}

/** Values of a sheet's cells, computed on demand and remembered. Make a new one after the sheet changes. */
export function createEvaluator(tabs: readonly Tab[], options: { today?: () => number; steps?: number } = {}) {
  const budget = options.steps ?? STEP_BUDGET;
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));
  const byName = new Map(tabs.map((tab) => [tab.name.toLowerCase(), tab]));
  const parsed = new Map<string, Node | FormulaError>();
  const values = new Map<string, CellValue>();
  const filled = new Map<string, Array<[number, number, string]>>();
  const visiting = new Set<string>();
  let steps = 0, depth = 0, frames = 0, spent = false;
  const step = (n = 1) => {
    steps += n;
    if (steps > budget) { spent = true; throw new OutOfSteps(); }
  };
  const filledOf = (tab: Tab) => {
    let list = filled.get(tab.id);
    if (!list) {
      list = [];
      for (const [address, cell] of Object.entries(tab.cells)) {
        const at = cell.v === "" ? null : parseCellAddress(address);
        if (at) list.push([at.row, at.col, address]);
      }
      filled.set(tab.id, list);
    }
    return list;
  };

  const cellValue = (tab: Tab, address: string): CellValue => {
    const key = `${tab.id}!${address}`;
    const known = values.get(key);
    if (known !== undefined) return known;
    const raw = tab.cells[address]?.v ?? "";
    if (!isFormula(raw)) {
      const literal = literalValue(raw);
      values.set(key, literal);
      return literal;
    }
    if (spent) {
      values.set(key, new FormulaError("#NUM!"));
      return values.get(key)!;
    }
    if (visiting.has(key)) return new FormulaError("#REF!");
    if (depth >= DEPTH || frames >= FRAMES) throw new Deep(key);
    let node = parsed.get(raw);
    if (!node) { node = parse(raw.slice(1)); parsed.set(raw, node); }
    visiting.add(key);
    depth++;
    try {
      step();
      const result = node instanceof FormulaError ? node : scalarOf(evaluate(node, tab));
      values.set(key, result);
      return result;
    } finally {
      depth--;
      visiting.delete(key);
    }
  };

  /** A cell's value, computing a long chain of formulas from its far end so no single call goes too deep. */
  const value = (tabId: string, address: string): CellValue => {
    const tab = byId.get(tabId);
    if (!tab) return new FormulaError("#REF!");
    const pending = [`${tabId}!${address}`];
    while (pending.length) {
      const key = pending.at(-1)!;
      const cut = key.indexOf("!");
      try {
        cellValue(byId.get(key.slice(0, cut))!, key.slice(cut + 1));
        pending.pop();
      } catch (error) {
        visiting.clear();
        depth = 0;
        frames = 0;
        if (error instanceof OutOfSteps) return new FormulaError("#NUM!");
        if (error instanceof RangeError) {
          values.set(key, new FormulaError("#ERROR!"));
          pending.pop();
          continue;
        }
        if (!(error instanceof Deep)) throw error;
        // A loop longer than one reach comes back to a cell still waiting: it refers to itself.
        if (pending.includes(error.key)) values.set(error.key, new FormulaError("#REF!"));
        else pending.push(error.key);
      }
    }
    return values.get(`${tabId}!${address}`) ?? null;
  };

  const tabOf = (sheet: string | null, here: Tab) => (sheet === null ? here : byName.get(sheet.toLowerCase()) ?? null);

  const areaOf = (node: RefNode, here: Tab): Area | FormulaError => {
    const tab = tabOf(node.sheet, here);
    if (!tab) return new FormulaError("#REF!");
    const to = node.to ?? node.from;
    const r1 = node.from.row ?? 0, r2 = to.row ?? tab.rows - 1;
    return { tab, r1: Math.min(r1, r2), r2: Math.max(r1, r2), c1: Math.min(node.from.col, to.col), c2: Math.max(node.from.col, to.col) };
  };

  type Result = CellValue | Area;
  const isArea = (value: Result): value is Area => typeof value === "object" && value !== null && !(value instanceof FormulaError);
  const scalarOf = (value: Result): CellValue => {
    if (!isArea(value)) return value;
    if (value.r1 === value.r2 && value.c1 === value.c2) return cellValue(value.tab, cellAddress({ row: value.r1, col: value.c1 }));
    return new FormulaError("#VALUE!");
  };
  const at = (area: Area, row: number, col: number): CellValue => cellValue(area.tab, cellAddress({ row: area.r1 + row, col: area.c1 + col }));

  /** Every filled cell of an area, in row order, or each scalar. Blank cells of an area are left out. */
  function* cellsOf(value: Result): Generator<CellValue> {
    if (!isArea(value)) { yield value; return; }
    const area = (value.r2 - value.r1 + 1) * (value.c2 - value.c1 + 1);
    const list = filledOf(value.tab);
    if (area > list.length) {
      step(list.length);
      const inside = list.filter(([row, col]) => row >= value.r1 && row <= value.r2 && col >= value.c1 && col <= value.c2).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      for (const [, , address] of inside) yield cellValue(value.tab, address);
      return;
    }
    step(area);
    for (let row = value.r1; row <= value.r2; row++) {
      for (let col = value.c1; col <= value.c2; col++) {
        const address = cellAddress({ row, col });
        if (value.tab.cells[address]?.v) yield cellValue(value.tab, address);
      }
    }
  }

  const toNumber = (value: CellValue): number | FormulaError => {
    if (value === null) return 0;
    if (value instanceof FormulaError) return value;
    if (typeof value === "boolean") return value ? 1 : 0;
    if (typeof value === "number") return value;
    const number = numberFrom(value);
    return number === null ? new FormulaError("#VALUE!") : number;
  };
  const toBool = (value: CellValue): boolean | FormulaError => {
    if (value instanceof FormulaError) return value;
    if (typeof value === "string") {
      const upper = value.trim().toUpperCase();
      if (upper === "TRUE" || upper === "FALSE") return upper === "TRUE";
      return new FormulaError("#VALUE!");
    }
    return Boolean(value);
  };
  const finite = (value: number): number | FormulaError => (Number.isFinite(value) ? value : new FormulaError("#NUM!"));
  const joined = (...parts: string[]): string | FormulaError => {
    let length = 0;
    for (const part of parts) length += part.length;
    if (length > MAX_TEXT) return new FormulaError("#VALUE!");
    step(1 + (length >> 4));
    return parts.join("");
  };
  /** Whether text matches a pattern where * is any run and ? any one character. Security: no regular expression, which
   * backtracks without bound; here a star only moves the one place to go back to, and the work counts as steps. */
  const wildcard = (pattern: string, text: string): boolean => {
    let p = 0, t = 0, star = -1, mark = 0, work = 0;
    while (t < text.length) {
      if (++work === 4_096) { step(work); work = 0; }
      if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) { p++; t++; }
      else if (p < pattern.length && pattern[p] === "*") { star = p++; mark = t; }
      else if (star >= 0) { p = star + 1; t = ++mark; }
      else return false;
    }
    step(work);
    while (pattern[p] === "*") p++;
    return p === pattern.length;
  };

  const compare = (a: CellValue, b: CellValue): number => {
    const rank = (v: CellValue) => (typeof v === "number" ? 0 : typeof v === "string" ? 1 : typeof v === "boolean" ? 2 : -1);
    const left = a === null ? (typeof b === "string" ? "" : typeof b === "boolean" ? false : 0) : a;
    const right = b === null ? (typeof a === "string" ? "" : typeof a === "boolean" ? false : 0) : b;
    if (rank(left) !== rank(right)) return rank(left) - rank(right);
    if (typeof left === "string") {
      step(1 + ((left.length + (right as string).length) >> 4));
      const x = left.toLowerCase(), y = (right as string).toLowerCase();
      return x < y ? -1 : x > y ? 1 : 0;
    }
    return Number(left) - Number(right);
  };

  const binary = (op: string, a: CellValue, b: CellValue): CellValue => {
    if (a instanceof FormulaError) return a;
    if (b instanceof FormulaError) return b;
    if (op === "&") return joined(valueText(a), valueText(b));
    if (["=", "<>", "<", ">", "<=", ">="].includes(op)) {
      const c = compare(a, b);
      return op === "=" ? c === 0 : op === "<>" ? c !== 0 : op === "<" ? c < 0 : op === ">" ? c > 0 : op === "<=" ? c <= 0 : c >= 0;
    }
    const x = toNumber(a), y = toNumber(b);
    if (x instanceof FormulaError) return x;
    if (y instanceof FormulaError) return y;
    if (op === "+") return x + y;
    if (op === "-") return x - y;
    if (op === "*") return x * y;
    if (op === "/") return y === 0 ? new FormulaError("#DIV/0!") : x / y;
    return finite(x ** y);
  };

  const evaluate = (node: Node, here: Tab): Result => {
    frames++;
    try {
      return evaluateNode(node, here);
    } finally {
      frames--;
    }
  };
  const evaluateNode = (node: Node, here: Tab): Result => {
    switch (node.k) {
      case "num": case "str": case "bool": return node.v;
      case "err": return node.v;
      case "ref": return areaOf(node, here);
      case "neg": {
        const value = toNumber(scalarOf(evaluate(node.a, here)));
        return value instanceof FormulaError ? value : -value;
      }
      case "pct": {
        const value = toNumber(scalarOf(evaluate(node.a, here)));
        return value instanceof FormulaError ? value : value / 100;
      }
      case "bin": {
        // A long sum such as A1+B1+C1+… is deep on its left side: walk that side in a loop, not by recursion.
        const spine: Array<Extract<Node, { k: "bin" }>> = [];
        let left: Node = node;
        while (left.k === "bin") { spine.push(left); left = left.a; }
        let value = scalarOf(evaluate(left, here));
        for (let i = spine.length - 1; i >= 0; i--) value = binary(spine[i]!.op, value, scalarOf(evaluate(spine[i]!.b, here)));
        return value;
      }
      case "fn": return call(node.name, node.args, here);
    }
  };

  const numbersOf = (args: Node[], here: Tab, strict = false): number[] | FormulaError => {
    const out: number[] = [];
    for (const arg of args) {
      const result = evaluate(arg, here);
      for (const value of cellsOf(result)) {
        if (value instanceof FormulaError) return value;
        if (typeof value === "number") out.push(value);
        else if (!isArea(result) && value !== null) {
          // A value written in the call counts when it reads as a number; one in a cell is skipped unless it is a number.
          const number = toNumber(value);
          if (number instanceof FormulaError) { if (strict) return number; } else out.push(number);
        }
      }
    }
    return out;
  };

  const matches = (criterion: CellValue) => {
    const text = criterion === null ? "" : valueText(criterion);
    const m = /^(<>|<=|>=|=|<|>)?(.*)$/s.exec(text)!;
    const op = m[1] ?? "=", operand = m[2]!;
    const target: CellValue = typeof criterion === "string" ? literalValue(operand) : criterion;
    const pattern = typeof target === "string" && /[*?]/.test(target) ? target.toLowerCase() : null;
    return (value: CellValue) => {
      if (value instanceof FormulaError) return false;
      if (pattern !== null && (op === "=" || op === "<>")) {
        const text = value === null ? "" : valueText(value);
        step(1 + (text.length >> 4));
        return wildcard(pattern, text.toLowerCase()) === (op === "=");
      }
      if ((typeof target === "number") !== (typeof value === "number") && op !== "=" && op !== "<>") return false;
      const c = compare(value, target);
      return op === "=" ? c === 0 : op === "<>" ? c !== 0 : op === "<" ? c < 0 : op === ">" ? c > 0 : op === "<=" ? c <= 0 : c >= 0;
    };
  };

  const call = (name: string, args: Node[], here: Tab): Result => {
    const arg = (index: number): CellValue => (args[index] ? scalarOf(evaluate(args[index]!, here)) : null);
    const num = (index: number, fallback?: number): number | FormulaError => (args[index] === undefined && fallback !== undefined ? fallback : toNumber(arg(index)));
    const text = (index: number): string | FormulaError => {
      const value = arg(index);
      if (value instanceof FormulaError) return value;
      const out = valueText(value);
      step(1 + (out.length >> 4));
      return out;
    };
    const area = (index: number): Area | FormulaError => {
      const result = args[index] ? evaluate(args[index]!, here) : new FormulaError("#VALUE!");
      return isArea(result) ? result : result instanceof FormulaError ? result : new FormulaError("#VALUE!");
    };
    const count = (min: number, max = min) => args.length >= min && args.length <= max;
    const numeric = (run: (xs: number[]) => number | FormulaError) => {
      const xs = numbersOf(args, here);
      return xs instanceof FormulaError ? xs : run(xs);
    };
    const round = (mode: "near" | "up" | "down") => {
      if (!count(1, 2)) return new FormulaError("#VALUE!");
      const x = num(0), digits = num(1, 0);
      if (x instanceof FormulaError) return x;
      if (digits instanceof FormulaError) return digits;
      const factor = 10 ** Math.trunc(digits), scaled = Math.abs(x) * factor;
      const r = mode === "near" ? Math.round(Number(scaled.toPrecision(15))) : mode === "up" ? Math.ceil(Number(scaled.toPrecision(15))) : Math.floor(Number(scaled.toPrecision(15)));
      return Math.sign(x) * r / factor;
    };
    const conditional = (kind: "sum" | "count" | "average") => {
      if (!count(kind === "count" ? 2 : 2, kind === "count" ? 2 : 3)) return new FormulaError("#VALUE!");
      const range = area(0);
      if (range instanceof FormulaError) return range;
      const test = matches(arg(1));
      const sumArea = kind !== "count" && args[2] ? area(2) : range;
      if (sumArea instanceof FormulaError) return sumArea;
      let total = 0, n = 0;
      const rows = range.r2 - range.r1 + 1, cols = range.c2 - range.c1 + 1;
      step(rows * cols);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          if (!test(at(range, r, c))) continue;
          n++;
          if (kind !== "count") {
            const value = at(sumArea, r, c);
            if (typeof value === "number") total += value;
          }
        }
      }
      if (kind === "count") return n;
      if (kind === "sum") return total;
      return n ? total / n : new FormulaError("#DIV/0!");
    };
    const datePart = (part: "y" | "m" | "d") => {
      const serial = num(0);
      if (serial instanceof FormulaError) return serial;
      const date = serialDate(serial);
      return part === "y" ? date.getUTCFullYear() : part === "m" ? date.getUTCMonth() + 1 : date.getUTCDate();
    };

    switch (name) {
      case "SUM": return numeric((xs) => xs.reduce((a, b) => a + b, 0));
      case "PRODUCT": return numeric((xs) => xs.reduce((a, b) => a * b, 1));
      case "AVERAGE": return numeric((xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : new FormulaError("#DIV/0!")));
      case "MIN": return numeric((xs) => (xs.length ? xs.reduce((a, b) => (b < a ? b : a)) : 0));
      case "MAX": return numeric((xs) => (xs.length ? xs.reduce((a, b) => (b > a ? b : a)) : 0));
      case "MEDIAN": return numeric((xs) => {
        if (!xs.length) return new FormulaError("#NUM!");
        const sorted = [...xs].sort((a, b) => a - b), mid = sorted.length >> 1;
        return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
      });
      case "COUNT": {
        let n = 0;
        for (const a of args) for (const value of cellsOf(evaluate(a, here))) if (typeof value === "number") n++;
        return n;
      }
      case "COUNTA": {
        let n = 0;
        for (const a of args) for (const value of cellsOf(evaluate(a, here))) if (value !== null && value !== "") n++;
        return n;
      }
      case "COUNTBLANK": {
        const range = area(0);
        if (range instanceof FormulaError) return range;
        let filledCount = 0;
        for (const value of cellsOf(range)) if (value !== null && value !== "") filledCount++;
        return (range.r2 - range.r1 + 1) * (range.c2 - range.c1 + 1) - filledCount;
      }
      case "ROUND": return round("near");
      case "ROUNDUP": return round("up");
      case "ROUNDDOWN": return round("down");
      case "INT": case "ABS": case "SQRT": {
        if (!count(1)) return new FormulaError("#VALUE!");
        const x = num(0);
        if (x instanceof FormulaError) return x;
        if (name === "INT") return Math.floor(x);
        if (name === "ABS") return Math.abs(x);
        return x < 0 ? new FormulaError("#NUM!") : Math.sqrt(x);
      }
      case "POWER": case "MOD": {
        if (!count(2)) return new FormulaError("#VALUE!");
        const x = num(0), y = num(1);
        if (x instanceof FormulaError) return x;
        if (y instanceof FormulaError) return y;
        if (name === "POWER") return finite(x ** y);
        return y === 0 ? new FormulaError("#DIV/0!") : x - y * Math.floor(x / y);
      }
      case "IF": {
        if (!count(1, 3)) return new FormulaError("#VALUE!");
        const test = toBool(arg(0));
        if (test instanceof FormulaError) return test;
        return test ? (args[1] ? evaluate(args[1], here) : true) : (args[2] ? evaluate(args[2], here) : false);
      }
      case "IFERROR": {
        if (!count(2)) return new FormulaError("#VALUE!");
        const value = arg(0);
        return value instanceof FormulaError ? evaluate(args[1]!, here) : value;
      }
      case "AND": case "OR": {
        let result = name === "AND";
        for (const a of args) {
          for (const value of cellsOf(evaluate(a, here))) {
            if (value === null) continue;
            const b = toBool(value);
            if (b instanceof FormulaError) return b;
            result = name === "AND" ? result && b : result || b;
          }
        }
        return result;
      }
      case "NOT": {
        const b = toBool(arg(0));
        return b instanceof FormulaError ? b : !b;
      }
      case "CONCAT": case "CONCATENATE": {
        let out = "";
        for (const a of args) for (const value of cellsOf(evaluate(a, here))) {
          if (value instanceof FormulaError) return value;
          const next = joined(out, valueText(value));
          if (next instanceof FormulaError) return next;
          out = next;
        }
        return out;
      }
      case "TEXTJOIN": {
        if (args.length < 3) return new FormulaError("#VALUE!");
        const delimiter = text(0), skip = toBool(arg(1));
        if (delimiter instanceof FormulaError) return delimiter;
        if (skip instanceof FormulaError) return skip;
        let out: string | null = null;
        for (const a of args.slice(2)) for (const value of cellsOf(evaluate(a, here))) {
          if (value instanceof FormulaError) return value;
          const part = valueText(value);
          if (part === "" && skip) continue;
          const next: string | FormulaError = out === null ? part : joined(out, delimiter, part);
          if (next instanceof FormulaError) return next;
          out = next;
        }
        return out ?? "";
      }
      case "LEN": case "UPPER": case "LOWER": case "TRIM": {
        const s = text(0);
        if (s instanceof FormulaError) return s;
        return name === "LEN" ? s.length : name === "UPPER" ? s.toUpperCase() : name === "LOWER" ? s.toLowerCase() : s.trim().replace(/ +/g, " ");
      }
      case "LEFT": case "RIGHT": {
        const s = text(0), n = num(1, 1);
        if (s instanceof FormulaError) return s;
        if (n instanceof FormulaError) return n;
        if (n < 0) return new FormulaError("#VALUE!");
        return name === "LEFT" ? s.slice(0, n) : n === 0 ? "" : s.slice(-n);
      }
      case "MID": {
        const s = text(0), start = num(1), n = num(2);
        if (s instanceof FormulaError) return s;
        if (start instanceof FormulaError) return start;
        if (n instanceof FormulaError) return n;
        if (start < 1 || n < 0) return new FormulaError("#VALUE!");
        return s.slice(start - 1, start - 1 + n);
      }
      case "SUBSTITUTE": {
        const s = text(0), from = text(1), to = text(2);
        if (s instanceof FormulaError) return s;
        if (from instanceof FormulaError) return from;
        if (to instanceof FormulaError) return to;
        if (from === "") return s;
        const parts = s.split(from);
        if (s.length + (parts.length - 1) * (to.length - from.length) > MAX_TEXT) return new FormulaError("#VALUE!");
        return parts.join(to);
      }
      case "SUMIF": return conditional("sum");
      case "COUNTIF": return conditional("count");
      case "AVERAGEIF": return conditional("average");
      case "VLOOKUP": case "HLOOKUP": {
        if (!count(3, 4)) return new FormulaError("#VALUE!");
        const wanted = arg(0), table = area(1), index = num(2);
        if (wanted instanceof FormulaError) return wanted;
        if (table instanceof FormulaError) return table;
        if (index instanceof FormulaError) return index;
        const sorted = args[3] === undefined ? true : toBool(arg(3));
        if (sorted instanceof FormulaError) return sorted;
        const vertical = name === "VLOOKUP";
        const length = vertical ? table.r2 - table.r1 + 1 : table.c2 - table.c1 + 1;
        const width = vertical ? table.c2 - table.c1 + 1 : table.r2 - table.r1 + 1;
        if (index < 1 || index > width) return new FormulaError("#REF!");
        step(length);
        const key = (i: number) => (vertical ? at(table, i, 0) : at(table, 0, i));
        let found = -1;
        for (let i = 0; i < length; i++) {
          const c = compare(key(i), wanted);
          if (c === 0) { found = i; break; }
          if (sorted && c < 0) found = i;
          else if (sorted && c > 0) break;
        }
        if (found < 0) return new FormulaError("#N/A");
        return vertical ? at(table, found, Math.trunc(index) - 1) : at(table, Math.trunc(index) - 1, found);
      }
      case "INDEX": {
        if (!count(2, 3)) return new FormulaError("#VALUE!");
        const table = area(0), row = num(1), col = num(2, 1);
        if (table instanceof FormulaError) return table;
        if (row instanceof FormulaError) return row;
        if (col instanceof FormulaError) return col;
        const r = Math.trunc(row) - 1, c = Math.trunc(col) - 1;
        if (r < 0 || c < 0 || r > table.r2 - table.r1 || c > table.c2 - table.c1) return new FormulaError("#REF!");
        return at(table, r, c);
      }
      case "MATCH": {
        if (!count(2, 3)) return new FormulaError("#VALUE!");
        const wanted = arg(0), list = area(1), type = num(2, 1);
        if (wanted instanceof FormulaError) return wanted;
        if (list instanceof FormulaError) return list;
        if (type instanceof FormulaError) return type;
        const vertical = list.c1 === list.c2;
        const length = vertical ? list.r2 - list.r1 + 1 : list.c2 - list.c1 + 1;
        step(length);
        let found = -1;
        for (let i = 0; i < length; i++) {
          const c = compare(vertical ? at(list, i, 0) : at(list, 0, i), wanted);
          if (type === 0) { if (c === 0) { found = i; break; } continue; }
          if (type > 0 ? c <= 0 : c >= 0) found = i;
          else break;
        }
        return found < 0 ? new FormulaError("#N/A") : found + 1;
      }
      case "TODAY": return Math.floor((options.today?.() ?? Date.now()) / DAY_MS) + EPOCH;
      case "DATE": {
        const y = num(0), m = num(1), d = num(2);
        if (y instanceof FormulaError) return y;
        if (m instanceof FormulaError) return m;
        if (d instanceof FormulaError) return d;
        return dateSerial(Math.trunc(y), Math.trunc(m), Math.trunc(d));
      }
      case "YEAR": return datePart("y");
      case "MONTH": return datePart("m");
      case "DAY": return datePart("d");
      case "ISBLANK": return arg(0) === null;
      case "ISNUMBER": return typeof arg(0) === "number";
      case "ISTEXT": return typeof arg(0) === "string";
      case "ISERROR": return arg(0) instanceof FormulaError;
      default: return new FormulaError("#NAME?");
    }
  };

  return { value, /** Steps taken so far. Past the budget, the values not computed yet are #NUM!. */ used: () => ({ steps, spent }) };
}

export const FORMULA_FUNCTIONS = [
  "SUM", "PRODUCT", "AVERAGE", "MIN", "MAX", "MEDIAN", "COUNT", "COUNTA", "COUNTBLANK", "ROUND", "ROUNDUP", "ROUNDDOWN", "INT", "ABS", "SQRT",
  "POWER", "MOD", "IF", "IFERROR", "AND", "OR", "NOT", "CONCAT", "CONCATENATE", "TEXTJOIN", "LEN", "UPPER", "LOWER", "TRIM", "LEFT", "RIGHT",
  "MID", "SUBSTITUTE", "SUMIF", "COUNTIF", "AVERAGEIF", "VLOOKUP", "HLOOKUP", "INDEX", "MATCH", "TODAY", "DATE", "YEAR", "MONTH", "DAY",
  "ISBLANK", "ISNUMBER", "ISTEXT", "ISERROR",
] as const;

const KNOWN_FUNCTIONS = new Set<string>(FORMULA_FUNCTIONS);

/** Whether a formula is one Sheets can compute: it parses, calls only FORMULA_FUNCTIONS and names only these tabs.
 * Security: only such a formula may go out as a live formula, as in an .xlsx, where another app would run whatever it
 * names, such as a web call or a link to another file. */
export function plainFormula(formula: string, tabNames: readonly string[]): boolean {
  if (!isFormula(formula)) return false;
  const tokens = tokenize(formula.slice(1));
  if (!tokens || parse(formula.slice(1)) instanceof FormulaError) return false;
  const names = new Set(tabNames.map((name) => name.toLowerCase()));
  return tokens.every((token) =>
    token.t === "fn" ? KNOWN_FUNCTIONS.has(token.v)
      : token.t === "ref" ? token.sheet === null || names.has(token.sheet.toLowerCase())
        : token.t === "name" ? token.v === "TRUE" || token.v === "FALSE" : true);
}

/** One piece of a formula as typed: `start` counts from the "=". `body` and `sheet` are those of a reference. */
export interface FormulaPart { kind: Token["t"]; text: string; start: number; sheet?: string | null; body?: string }

/** The pieces of a formula, also of one still being typed, or null when a character or an open quote can't be read. */
export function formulaParts(formula: string): FormulaPart[] | null {
  if (!formula.startsWith("=") || formula.length > MAX_FORMULA) return null;
  let start = 1;
  return tokenize(formula.slice(1))?.map((token) => {
    const part: FormulaPart = { kind: token.t, text: token.s, start, ...(token.t === "ref" ? { sheet: token.sheet, body: token.body } : {}) };
    start += token.s.length;
    return part;
  }) ?? null;
}

/** Whether a formula can be read to its end. */
export const formulaParses = (formula: string): boolean => isFormula(formula) && !(parse(formula.slice(1)) instanceof FormulaError);

// Rewriting formulas when a sheet's shape changes, as a spreadsheet does: a reference follows the cells it named.

const quoteSheet = (name: string) => (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) && !/^[A-Za-z]{1,3}[0-9]+$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`);

function rewrite(formula: string, each: (token: Extract<Token, { t: "ref" }>) => string): string {
  if (!isFormula(formula)) return formula;
  const tokens = tokenize(formula.slice(1));
  if (!tokens) return formula;
  return `=${tokens.map((token) => (token.t === "ref" ? each(token) : token.s)).join("")}`;
}

const sameName = (a: string | null, b: string) => a !== null && a.toLowerCase() === b.toLowerCase();

/** A formula after the tab it names is renamed. */
export function renameSheetIn(formula: string, from: string, to: string): string {
  return rewrite(formula, (token) => (sameName(token.sheet, from) ? `${quoteSheet(to)}!${token.body}` : token.s));
}

/** A formula after the tab it names is deleted: each reference to it becomes #REF!. */
export function dropSheetIn(formula: string, name: string): string {
  return rewrite(formula, (token) => (sameName(token.sheet, name) ? "#REF!" : token.s));
}

/** A formula after rows or columns of a tab were inserted (count above 0) or deleted (below 0) at `at`, zero-based.
 * `here` is the tab the formula is in; `tab` the tab that changed. */
export function shiftIn(formula: string, change: { here: string; tab: string; axis: "row" | "col"; at: number; count: number }): string {
  const { axis, at, count } = change;
  return rewrite(formula, (token) => {
    const target = token.sheet ?? change.here;
    if (target.toLowerCase() !== change.tab.toLowerCase()) return token.s;
    const prefix = token.s.slice(0, token.s.length - token.body.length);
    const ends = token.body.split(":");
    const parts = ends.map((end) => {
      const m = /^(\$?)([A-Za-z]{1,3})(?:(\$?)([0-9]+))?$/.exec(end)!;
      return { colAbs: m[1]!, col: columnIndex(m[2]!)!, rowAbs: m[3] ?? "", row: m[4] === undefined ? null : Number(m[4]) - 1 };
    });
    const get = (p: (typeof parts)[number]) => (axis === "row" ? p.row : p.col);
    const set = (p: (typeof parts)[number], value: number) => (axis === "row" ? (p.row = value) : (p.col = value));
    if (parts.some((p) => get(p) === null)) {
      if (axis === "row") return token.s;
    }
    if (count > 0) {
      for (const p of parts) if (get(p)! >= at) set(p, get(p)! + count);
    } else {
      const gone = -count, end = at + gone;
      if (parts.length === 1) {
        const p = parts[0]!;
        if (get(p)! >= at && get(p)! < end) return "#REF!";
        if (get(p)! >= end) set(p, get(p)! - gone);
      } else {
        const [a, b] = parts as [(typeof parts)[number], (typeof parts)[number]];
        const lo = Math.min(get(a)!, get(b)!), hi = Math.max(get(a)!, get(b)!);
        if (lo >= at && hi < end) return "#REF!";
        const newLo = lo >= end ? lo - gone : lo >= at ? at : lo;
        const newHi = hi >= end ? hi - gone : hi >= at ? at - 1 : hi;
        const aFirst = get(a)! <= get(b)!;
        set(a, aFirst ? newLo : newHi);
        set(b, aFirst ? newHi : newLo);
      }
    }
    const text = parts.map((p) => `${p.colAbs}${columnName(p.col)}${p.row === null ? "" : `${p.rowAbs}${p.row + 1}`}`).join(":");
    return `${prefix}${text}`;
  });
}

/** A formula after its row moved from `from` to `to`, zero-based, as a sort moves it: a reference to cells of that same
 * row follows it, and one to any other cell, or with a fixed row such as B$2, stays. */
export function moveRowIn(formula: string, change: { here: string; from: number; to: number }): string {
  return rewrite(formula, (token) => {
    if (token.sheet !== null && !sameName(token.sheet, change.here)) return token.s;
    const ends = token.body.split(":").map((end) => /^(\$?[A-Za-z]{1,3})([0-9]+)$/.exec(end));
    if (!ends.every((end) => end !== null && Number(end[2]) - 1 === change.from)) return token.s;
    return token.s.slice(0, token.s.length - token.body.length) + ends.map((end) => `${end![1]}${change.to + 1}`).join(":");
  });
}

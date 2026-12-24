import { promisify } from "node:util";
import { inflateRaw } from "node:zlib";

import { dateSerial, formulaParts, generalNumber, isFormula, literalValue, plainFormula, serialDate } from "../../shared/sheet-formula.ts";
import { cellAddress, columnIndex, columnName, parseCellAddress, SHEET_LIMITS as L, type CellPosition, type SheetFill, type SheetFormat, type SheetStyle } from "../../shared/sheet.ts";
import { cleanTabName } from "./ops.ts";

// Reads an Excel workbook (.xlsx) or a CSV file into the tabs of a sheet: values, formulas that Sheets can compute,
// number formats, bold, fill, alignment, widths and the rows and columns kept in view. Macros, links, pictures, charts
// and formulas that Sheets doesn't know are left out; such a formula leaves the value it showed.

export interface ImportedTab {
  name: string;
  rows: number;
  columns: number;
  cells: Record<string, string>;
  formats: Record<string, SheetFormat>;
  widths: Record<string, number>;
  styles: Record<string, SheetStyle>;
  frozen?: { rows: number; columns: number };
}

export type SheetImportCode = "file_unreadable" | "file_too_big" | "file_old_or_locked";
export class SheetImportError extends Error {
  readonly code: SheetImportCode;
  constructor(code: SheetImportCode) {
    super({
      file_unreadable: "This is not a readable Excel or CSV file.",
      file_too_big: `This file is too big. A sheet holds up to ${L.cells} filled cells, ${L.tabs} tabs, and ${L.rows} rows and ${L.columns} columns in a tab.`,
      file_old_or_locked: "This is an old .xls file or it is locked with a password. Save it as .xlsx without a password.",
    }[code]);
    this.code = code;
  }
}

export const IMPORT_BYTES = 10_000_000;
/** Security: what the parts of one workbook may unpack to together, so a small file can't fill the memory. */
const UNPACKED_BYTES = 40_000_000;
const PARTS = 5_000;
const TAG_CHARS = 20_000;
/** Tags and character codes in all parts together. A full sheet has some 700,000. */
const MARKS = 3_000_000;
/** Security: what each tag may cost is bounded too. More number formats and looks than Excel itself keeps are left out,
 * a format is read by its first characters, and the formulas read or filled down count against `L.bytes` together. */
const FORMATS = 1_000, LOOKS = 65_490, FORMAT_CHARS = 1_000;
const SMALLEST = { rows: 100, columns: 26 };
const unreadable = () => new SheetImportError("file_unreadable");
const tooBig = () => new SheetImportError("file_too_big");
const inflate = promisify(inflateRaw) as (data: Uint8Array, options: { maxOutputLength: number }) => Promise<Buffer>;

export async function importSheetFile(file: Buffer, fileName: string): Promise<ImportedTab[]> {
  if (file.length > IMPORT_BYTES) throw tooBig();
  if (file.length >= 4 && file.readUInt32LE(0) === 0x04034b50) return importXlsx(file);
  if (file.length >= 4 && file.readUInt32BE(0) === 0xd0cf11e0) throw new SheetImportError("file_old_or_locked");
  return [importCsv(textOf(file), fileName)];
}

/** What is typed for a text, with a leading ' where it would be read as something else. */
const asText = (text: string): string => {
  if (text.length > L.cell) throw tooBig();
  return text !== "" && (isFormula(text) || literalValue(text) !== text) ? `'${text}` : text;
};

/** One tab being read, which refuses more than a sheet can hold as soon as it comes by. */
function tabInto(name: string, budget: { cells: number; chars: number }) {
  const cells: Record<string, string> = {};
  let rows = 0, columns = 0;
  return {
    cells,
    add(at: CellPosition, raw: string) {
      if (raw === "") return;
      budget.cells++;
      budget.chars += raw.length;
      if (at.row >= L.rows || at.col >= L.columns || raw.length > L.cell || budget.cells > L.cells || budget.chars > L.bytes) throw tooBig();
      cells[cellAddress(at)] = raw;
      rows = Math.max(rows, at.row + 1);
      columns = Math.max(columns, at.col + 1);
    },
    done: (looks: Partial<ImportedTab> = {}): ImportedTab => ({
      name, cells, rows: Math.max(rows, SMALLEST.rows), columns: Math.max(columns, SMALLEST.columns), formats: {}, widths: {}, styles: {}, ...looks,
    }),
  };
}

// CSV

function textOf(file: Buffer): string {
  if (file.length >= 2 && file[0] === 0xff && file[1] === 0xfe) return new TextDecoder("utf-16le").decode(file);
  if (file.length >= 2 && file[0] === 0xfe && file[1] === 0xff) return new TextDecoder("utf-16be").decode(file);
  if (file.includes(0)) throw unreadable();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(file);
  } catch {
    // Excel on Windows saves plain "CSV" this way.
    return new TextDecoder("windows-1252").decode(file);
  }
}

/** The character between fields: the one that the first lines hold most often outside quotes. */
function delimiterOf(text: string): string {
  const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0, "|": 0 };
  let quoted = false, lines = 0;
  for (let i = 0; i < text.length && lines < 10; i++) {
    const c = text[i]!;
    if (c === '"') quoted = !quoted;
    else if (!quoted && c === "\n") lines++;
    else if (!quoted && counts[c] !== undefined) counts[c]!++;
  }
  return Object.entries(counts).reduce((best, one) => (one[1] > best[1] ? one : best))[0];
}

function importCsv(text: string, fileName: string): ImportedTab {
  const between = delimiterOf(text);
  const cleaned = cleanTabName(fileName.replace(/\.[^.]*$/, "").replace(/[[\]*?/\\:!]/g, " ").slice(0, 31).replace(/^[' ]+|[' ]+$/g, ""));
  const tab = tabInto(typeof cleaned === "string" ? cleaned : "Sheet1", { cells: 0, chars: 0 });
  // A file's formula stays text, and so does a number that would lose digits, such as 007 or +62812.
  const put = (row: number, col: number, field: string) => tab.add({ row, col }, field.length <= L.cell && (isFormula(field) || /^\s*[+-]?0\d|^\s*\+|\d{16}/.test(field)) ? asText(field) : field);
  let row = 0, col = 0, at = 0;
  while (at < text.length) {
    let field = "";
    if (text[at] === '"') {
      at++;
      for (;;) {
        const end = text.indexOf('"', at);
        field += text.slice(at, end === -1 ? undefined : end);
        at = end === -1 ? text.length : end + 1;
        if (end === -1 || text[at] !== '"') break;
        field += '"';
        at++;
      }
    }
    let end = at;
    while (end < text.length && text[end] !== between && text[end] !== "\n" && text[end] !== "\r") end++;
    put(row, col, field + text.slice(at, end));
    if (text[end] === between) col++;
    else {
      row++;
      col = 0;
      if (text[end] === "\r" && text[end + 1] === "\n") end++;
    }
    at = end + 1;
  }
  return tab.done();
}

// ZIP and XML

interface Part { method: number; packed: number; offset: number }

function partsOf(file: Buffer): Map<string, Part> {
  let end = file.length - 22;
  const first = Math.max(0, end - 0xffff);
  while (end >= first && file.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < first) throw unreadable();
  const count = file.readUInt16LE(end + 10);
  if (count > PARTS) throw tooBig();
  const parts = new Map<string, Part>();
  let at = file.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (at + 46 > file.length || file.readUInt32LE(at) !== 0x02014b50) throw unreadable();
    if (file.readUInt16LE(at + 8) & 1) throw new SheetImportError("file_old_or_locked");
    const name = file.readUInt16LE(at + 28);
    parts.set(file.toString("utf8", at + 46, at + 46 + name).toLowerCase(), { method: file.readUInt16LE(at + 10), packed: file.readUInt32LE(at + 20), offset: file.readUInt32LE(at + 42) });
    at += 46 + name + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32);
  }
  return parts;
}

type Attributes = Record<string, string>;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescape = (text: string): string => (!text.includes("&") ? text : text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/gi, (whole, name: string) => {
  if (!name.startsWith("#")) return ENTITIES[name.toLowerCase()] ?? whole;
  const code = name[1]!.toLowerCase() === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
}));

function attributesOf(tag: string): Attributes {
  const attributes: Attributes = Object.create(null) as Attributes;
  let at = tag.search(/\s/);
  while (at !== -1 && at < tag.length) {
    const equals = tag.indexOf("=", at);
    if (equals === -1) break;
    const name = tag.slice(at, equals).trim();
    let open = equals + 1;
    while (tag[open] === " ") open++;
    const quote = tag[open];
    const close = quote === '"' || quote === "'" ? tag.indexOf(quote, open + 1) : -1;
    if (close === -1) break;
    attributes[name.slice(name.indexOf(":") + 1)] = unescape(tag.slice(open + 1, close));
    at = close + 1;
  }
  return attributes;
}

/** Walks the elements of an XML part in one pass. Security: a part with a document type is refused, so nothing in it can
 * name another file or grow as it is read. */
function walk(xml: string, on: { open(name: string, attributes: () => Attributes): void; close(name: string): void; text?(text: string): void }): void {
  let at = 0;
  for (;;) {
    const start = xml.indexOf("<", at);
    if (start === -1) return;
    if (start > at) on.text?.(unescape(xml.slice(at, start)));
    if (xml.startsWith("<!--", start)) {
      const end = xml.indexOf("-->", start);
      if (end === -1) return;
      at = end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", start)) {
      const end = xml.indexOf("]]>", start);
      if (end === -1) return;
      on.text?.(xml.slice(start + 9, end));
      at = end + 3;
      continue;
    }
    if (xml.startsWith("<!", start)) throw unreadable();
    const end = xml.indexOf(">", start);
    if (end === -1 || end - start > TAG_CHARS) throw unreadable();
    at = end + 1;
    if (xml[start + 1] === "?") continue;
    const closing = xml[start + 1] === "/", alone = xml[end - 1] === "/";
    const tag = xml.slice(start + (closing ? 2 : 1), alone ? end - 1 : end);
    const space = tag.search(/\s/), full = space === -1 ? tag : tag.slice(0, space), name = full.slice(full.indexOf(":") + 1);
    if (!closing) on.open(name, () => attributesOf(tag));
    if (closing || alone) on.close(name);
  }
}

// Excel workbooks

/** What a number format means for a column, or null for one that a sheet shows as it is. */
function formatOf(id: number, code: string | undefined): SheetFormat | null {
  if (code === undefined) {
    if ((id >= 14 && id <= 17) || id === 22) return { kind: "date" };
    if (id === 9 || id === 10) return { kind: "percent", decimals: id === 10 ? 2 : 0 };
    if ([5, 6, 7, 8, 42, 44].includes(id)) return { kind: "currency", currency: "USD", decimals: id === 7 || id === 8 || id === 44 ? 2 : 0 };
    if ([2, 3, 4, 37, 38, 39, 40, 41, 43].includes(id)) return { kind: "number", decimals: [3, 37, 38, 41].includes(id) ? 0 : 2 };
    return null;
  }
  const shown = code.slice(0, FORMAT_CHARS).split(";")[0]!.slice(0, 200), bare = shown.replace(/"[^"]*"|\[[^\]]*\]|\\./g, "");
  const decimals = Math.min(6, /[.](0+)/.exec(bare)?.[1]!.length ?? 0);
  if (/general|@/i.test(bare)) return null;
  if (/[yd]/i.test(bare) || /mmm/i.test(bare)) return { kind: "date" };
  if (/[hms]/i.test(bare)) return null;
  if (bare.includes("%")) return { kind: "percent", decimals };
  const currency = /\b(USD|IDR|EUR|GBP|JPY|SGD|AUD|MYR|INR|BRL|CNY)\b/.exec(shown)?.[1] ?? (/\bRp/i.test(shown) ? "IDR" : shown.includes("€") ? "EUR" : shown.includes("£") ? "GBP" : shown.includes("R$") ? "BRL" : shown.includes("¥") ? "JPY" : shown.includes("$") ? "USD" : null);
  if (currency) return { kind: "currency", currency, decimals };
  return bare.includes(",") || decimals ? { kind: "number", decimals } : null;
}

/** The named fill nearest to a light color of a workbook. A dark one, made for white text, has none. */
function fillOf(attributes: Attributes): SheetFill | null {
  if (attributes.theme !== undefined) {
    const theme = Number(attributes.theme), tint = Number(attributes.tint ?? 0);
    if (theme <= 1) return theme === 0 && tint < 0 && tint > -0.4 ? "gray" : null;
    return tint > 0.3 ? ([null, null, null, "blue", "blue", "orange", "gray", "yellow", "blue", "green"] as const)[theme] ?? null : null;
  }
  const hex = /^(?:[0-9a-f]{2})?([0-9a-f]{6})$/i.exec(attributes.rgb ?? "")?.[1];
  if (!hex) return null;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
  const high = Math.max(r, g, b), low = Math.min(r, g, b), spread = high - low;
  if (high + low < 300 || low >= 250) return null;
  if (spread < 14) return "gray";
  const hue = ((high === r ? (g - b) / spread : high === g ? 2 + (b - r) / spread : 4 + (r - g) / spread) * 60 + 360) % 360;
  return hue < 15 || hue >= 300 ? "pink" : hue < 42 ? "orange" : hue < 70 ? "yellow" : hue < 165 ? "green" : hue < 250 ? "blue" : "purple";
}

interface Look { format: SheetFormat | null; style: SheetStyle | null }

function looksOf(xml: string): Look[] {
  const codes = new Map<number, string>(), formats = new Map<number, SheetFormat | null>(), bold: boolean[] = [], fills: Array<SheetFill | null> = [], looks: Look[] = [];
  let inside = "";
  walk(xml, {
    open(name, attributes) {
      if (["numFmts", "fonts", "fills", "cellXfs", "cellStyleXfs", "dxfs", "borders"].includes(name)) inside = name;
      else if (inside === "numFmts" && name === "numFmt") {
        const one = attributes();
        if (codes.size < FORMATS) codes.set(Number(one.numFmtId), (one.formatCode ?? "").slice(0, FORMAT_CHARS));
      }
      else if (inside === "fonts" && name === "font") bold.push(false);
      else if (inside === "fonts" && name === "b" && bold.length) bold[bold.length - 1] = !/^(0|false)$/.test(attributes().val ?? "");
      else if (inside === "fills" && name === "fill") fills.push(null);
      else if (inside === "fills" && name === "fgColor" && fills.length > 2) fills[fills.length - 1] = fillOf(attributes());
      else if (inside === "cellXfs" && looks.length >= LOOKS) return;
      else if (inside === "cellXfs" && name === "xf") {
        const one = attributes(), id = Number(one.numFmtId ?? 0), fill = fills[Number(one.fillId ?? 0)];
        const style: SheetStyle = { ...(bold[Number(one.fontId ?? 0)] ? { bold: true } : {}), ...(fill ? { fill } : {}) };
        if (!formats.has(id)) formats.set(id, formatOf(id, codes.get(id)));
        looks.push({ format: formats.get(id)!, style: Object.keys(style).length ? style : null });
      } else if (inside === "cellXfs" && name === "alignment" && looks.length) {
        const side = attributes().horizontal;
        if (side === "left" || side === "center" || side === "right") looks[looks.length - 1]!.style = { ...looks[looks.length - 1]!.style, align: side };
      }
    },
    close(name) { if (name === inside) inside = ""; },
  });
  return looks;
}

function sharedTexts(xml: string): string[] {
  const texts: string[] = [];
  let now: string | null = null, reads = false, phonetic = false, chars = 0;
  walk(xml, {
    open(name) {
      if (name === "si") now = "";
      else if (name === "rPh") phonetic = true;
      else if (name === "t") reads = !phonetic;
    },
    text(text) {
      if (reads && now !== null) now += text;
    },
    close(name) {
      if (name === "t") reads = false;
      else if (name === "rPh") phonetic = false;
      else if (name === "si") {
        texts.push(now ?? "");
        chars += now?.length ?? 0;
        if (chars > UNPACKED_BYTES) throw tooBig();
        now = null;
      }
    },
  });
  return texts;
}

/** A formula as it reads after being filled `down` rows and `right` columns away, or null when it would leave the tab. */
function filled(formula: string, down: number, right: number): string | null {
  const parts = formulaParts(formula);
  if (!parts) return null;
  let fits = true;
  const text = parts.map((part) => {
    if (part.kind !== "ref" || !part.body || !part.text.endsWith(part.body)) return part.text;
    const body = part.body.split(":").map((end) => {
      const [, fixedCol, col, fixedRow, row] = /^(\$?)([A-Za-z]*)(\$?)(\d*)$/.exec(end) ?? [];
      if (col === undefined) { fits = false; return end; }
      const toCol = col && !fixedCol ? columnIndex(col)! + right : null, toRow = row && !fixedRow ? Number(row) + down : null;
      if ((toCol !== null && (toCol < 0 || toCol >= L.columns)) || (toRow !== null && toRow < 1)) { fits = false; return end; }
      return `${fixedCol}${toCol === null ? col : columnName(toCol)}${fixedRow}${toRow === null ? row : toRow}`;
    }).join(":");
    return part.text.slice(0, -part.body.length) + body;
  }).join("");
  return fits ? `=${text}` : null;
}

const pad = (n: number) => String(n).padStart(2, "0");
/** A date of a workbook as it is typed in a sheet. A time of day is kept as text after it. */
function dateText(serial: number): string | null {
  if (serial < 1 || serial >= dateSerial(10_000, 1, 1)) return null;
  const date = serialDate(serial), day = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  return serial % 1 ? `${day} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}` : day;
}

interface Book { texts: string[]; looks: Look[]; names: string[]; from1904: boolean; budget: { cells: number; chars: number; styled: number; formulas: number } }

function tabOf(xml: string, name: string, book: Book): ImportedTab {
  const tab = tabInto(name, book.budget), styles: Record<string, SheetStyle> = {}, widths: Record<string, number> = {};
  const formats = new Map<number, Map<string, number>>(), numbers = new Map<number, number>();
  // Null for one that Sheets can't compute, which is then read once and not for each cell.
  const shared = new Map<string, { formula: string; at: CellPosition } | null>();
  let frozen: ImportedTab["frozen"], row = -1, col = -1, columnTags = 0, cell: Attributes = {}, value = "", formula = "", formulaIs: Attributes | null = null, reading: "v" | "f" | "t" | null = null, inData = false;

  const read = (text: string): void => {
    book.budget.formulas += text.length;
    if (book.budget.formulas > L.bytes) throw tooBig();
  };
  const known = (typed: string): boolean => typed.length <= L.cell && plainFormula(typed, book.names);
  /** The formula of the cell just read, or "" when it has none that Sheets itself computes. */
  const typedFormula = (at: CellPosition): string => {
    if (!formulaIs || formulaIs.t === "array") return "";
    const id = formulaIs.t === "shared" ? formulaIs.si : undefined;
    if (formula !== "") {
      read(formula);
      const own = `=${formula.replace(/_xlfn\.|_xlws\./g, "")}`, computes = known(own);
      if (id !== undefined) shared.set(id, computes ? { formula: own, at } : null);
      return computes ? own : "";
    }
    const first = id === undefined ? null : shared.get(id);
    if (!first) return "";
    read(first.formula);
    const typed = filled(first.formula, at.row - first.at.row, at.col - first.at.col);
    return typed !== null && known(typed) ? typed : "";
  };

  const finish = () => {
    const at = { row, col }, look = book.looks[Number(cell.s ?? 0)];
    // Security: only a formula that Sheets itself computes comes in; any other leaves the value it showed.
    let raw = typedFormula(at), number = false;
    if (raw !== "") number = true;
    else if (cell.t === "s") raw = asText(book.texts[Number(value)] ?? "");
    else if (cell.t === "b") raw = value === "1" || value === "true" ? "TRUE" : value === "" ? "" : "FALSE";
    else if (cell.t === "d") raw = value.slice(0, 10);
    else if (cell.t === "str" || cell.t === "inlineStr" || cell.t === "e") raw = asText(value);
    else if (value !== "" && Number.isFinite(Number(value))) {
      number = true;
      const amount = Number(value) + (book.from1904 && look?.format?.kind === "date" ? 1_462 : 0);
      raw = (look?.format?.kind === "date" ? dateText(amount) : null) ?? generalNumber(amount);
    }
    tab.add(at, raw);
    if (look && at.row < L.rows && at.col < L.columns) {
      if (look.style && (raw !== "" || look.style.fill) && book.budget.styled < L.styled) {
        styles[cellAddress(at)] = look.style;
        book.budget.styled++;
      }
      if (number) {
        numbers.set(col, (numbers.get(col) ?? 0) + 1);
        const key = look.format ? JSON.stringify(look.format) : "", tally = formats.get(col) ?? new Map<string, number>();
        tally.set(key, (tally.get(key) ?? 0) + 1);
        formats.set(col, tally);
      }
    }
  };

  walk(xml, {
    open(tag, attributes) {
      if (tag === "sheetData") inData = true;
      else if (tag === "pane" && !inData) {
        const pane = attributes();
        if (pane.state?.startsWith("frozen")) {
          const held = { rows: Math.min(L.frozen.rows, Math.trunc(Number(pane.ySplit ?? 0)) || 0), columns: Math.min(L.frozen.columns, Math.trunc(Number(pane.xSplit ?? 0)) || 0) };
          if (held.rows > 0 || held.columns > 0) frozen = { rows: Math.max(0, held.rows), columns: Math.max(0, held.columns) };
        }
      } else if (tag === "col" && !inData) {
        // Each one holds a column or more, from left to right, so later ones are past the last column of a sheet.
        if (++columnTags > L.columns) return;
        const one = attributes(), width = Number(one.width), from = Number(one.min), to = Math.min(Number(one.max), L.columns);
        if (width > 0 && from >= 1) for (let n = from; n <= to; n++) widths[columnName(n - 1)] = Math.round(Math.min(L.width.max, Math.max(L.width.min, width * 7)));
      } else if (!inData) return;
      else if (tag === "row") {
        const n = Number(attributes().r);
        row = Number.isInteger(n) && n >= 1 ? n - 1 : row + 1;
        col = -1;
      } else if (tag === "c") {
        cell = attributes();
        const at = cell.r ? parseCellAddress(cell.r) : null;
        if (at) ({ row, col } = at);
        else col++;
        value = formula = "";
        formulaIs = null;
      } else if (tag === "f") {
        formulaIs = attributes();
        reading = "f";
      } else if (tag === "v") reading = "v";
      else if (tag === "t") reading = "t";
    },
    text(text) {
      if (reading === "f") formula += text;
      else if (reading) value += text;
    },
    close(tag) {
      if (tag === "c" && inData) finish();
      else if (tag === "f" || tag === "v" || tag === "t") reading = null;
      else if (tag === "sheetData") inData = false;
    },
  });
  // A sheet has one number format for a column: the one that most of its numbers have.
  const columnFormats: Record<string, SheetFormat> = {};
  for (const [at, tally] of formats) {
    const [key, times] = [...tally].reduce((best, one) => (one[1] > best[1] ? one : best));
    if (key && times * 2 > numbers.get(at)!) columnFormats[columnName(at)] = JSON.parse(key) as SheetFormat;
  }
  return tab.done({ styles, widths, formats: columnFormats, ...(frozen ? { frozen } : {}) });
}

async function importXlsx(file: Buffer): Promise<ImportedTab[]> {
  let left = UNPACKED_BYTES, marks = MARKS;
  const parts = partsOf(file);
  const read = async (name: string): Promise<string | null> => {
    const part = parts.get(name.toLowerCase());
    if (!part) return null;
    if (part.offset + 30 > file.length || file.readUInt32LE(part.offset) !== 0x04034b50) throw unreadable();
    const start = part.offset + 30 + file.readUInt16LE(part.offset + 26) + file.readUInt16LE(part.offset + 28);
    if (start + part.packed > file.length) throw unreadable();
    const packed = file.subarray(start, start + part.packed);
    let data: Buffer;
    if (part.method === 0) data = packed;
    else if (part.method !== 8) throw unreadable();
    else {
      try {
        data = await inflate(packed, { maxOutputLength: Math.max(1, left) });
      } catch (error) {
        throw (error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" ? tooBig() : unreadable();
      }
    }
    left -= data.length;
    if (left < 0) throw tooBig();
    for (const byte of data) if (byte === 0x3c || byte === 0x26) marks--;
    if (marks < 0) throw tooBig();
    return data.toString("utf8").replace(/^\uFEFF/, "");
  };
  const relations = async (name: string, folder: string) => {
    const found = new Map<string, { type: string; target: string }>();
    walk((await read(name)) ?? "", {
      open(tag, attributes) {
        if (tag !== "Relationship") return;
        const { Id, Type = "", Target = "", TargetMode } = attributes();
        // Security: only parts of this file are read, never an address that the file names.
        if (!Id || TargetMode === "External") return;
        const steps: string[] = [];
        for (const step of (Target.startsWith("/") ? Target : `${folder}/${Target}`).split("/")) {
          if (step === "..") steps.pop();
          else if (step && step !== ".") steps.push(step);
        }
        found.set(Id, { type: Type.slice(Type.lastIndexOf("/") + 1), target: steps.join("/") });
      },
      close() {},
    });
    return found;
  };
  const root = [...(await relations("_rels/.rels", "")).values()].find((one) => one.type === "officeDocument")?.target ?? "xl/workbook.xml";
  const folder = root.slice(0, Math.max(0, root.lastIndexOf("/"))), workbook = await read(root);
  if (workbook === null) throw unreadable();
  const links = await relations(`${folder ? `${folder}/` : ""}_rels/${root.slice(root.lastIndexOf("/") + 1)}.rels`, folder);
  const sheets: Array<{ name: string; part: string }> = [];
  let from1904 = false;
  walk(workbook, {
    open(tag, attributes) {
      if (tag === "workbookPr") from1904 = /^(1|true)$/.test(attributes().date1904 ?? "");
      if (tag !== "sheet") return;
      const one = attributes(), link = links.get(one.id ?? "");
      // A chart's own sheet has no cells.
      if (link?.type === "worksheet") sheets.push({ name: one.name ?? "", part: link.target });
    },
    close() {},
  });
  if (!sheets.length) throw unreadable();
  if (sheets.length > L.tabs) throw tooBig();
  const names: string[] = [];
  sheets.forEach((one, i) => {
    const cleaned = cleanTabName(one.name);
    let name = typeof cleaned === "string" ? cleaned : `Sheet${i + 1}`;
    for (let n = 2; names.some((was) => was.toLowerCase() === name.toLowerCase()); n++) name = `Sheet${i + n}`;
    names.push(name);
  });
  const partOf = (type: string) => [...links.values()].find((one) => one.type === type)?.target;
  const texts = partOf("sharedStrings"), look = partOf("styles");
  const book: Book = {
    texts: texts ? sharedTexts((await read(texts)) ?? "") : [], looks: look ? looksOf((await read(look)) ?? "") : [], names, from1904,
    budget: { cells: 0, chars: 0, styled: 0, formulas: 0 },
  };
  const tabs: ImportedTab[] = [];
  for (const [i, one] of sheets.entries()) {
    const xml = await read(one.part);
    if (xml === null) throw unreadable();
    tabs.push(tabOf(xml, names[i]!, book));
  }
  return tabs;
}

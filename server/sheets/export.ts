import { crc32, deflateRawSync } from "node:zlib";

import { createEvaluator, FormulaError, isFormula, plainFormula, renameSheetIn, valueText, type CellValue } from "../../shared/sheet-formula.ts";
import { cellAddress, columnIndex, csvField, usedRange, type SheetFormat, type SheetState, type SheetTab } from "../../shared/sheet.ts";

/** Characters of text one download may hold. Many cells can show the same long text, so the sum is capped. */
export const EXPORT_TEXT_LIMIT = 20_000_000;

export class ExportTooBig extends Error {
  constructor() { super("This sheet is too big to download in one file. Make its long texts shorter, or download one tab as CSV."); }
}

const counter = () => {
  let total = 0;
  return (text: string) => {
    total += text.length;
    if (total > EXPORT_TEXT_LIMIT) throw new ExportTooBig();
    return text;
  };
};

/** One tab as CSV: computed values, up to the last row and column that hold something. Throws ExportTooBig. */
export function sheetCsv(sheet: SheetState, tab: SheetTab): string {
  const evaluator = createEvaluator(sheet.tabs);
  const used = usedRange(tab);
  const count = counter();
  const lines: string[] = [];
  for (let row = 0; row <= used.row; row++) {
    const fields: string[] = [];
    for (let col = 0; col <= used.col; col++) fields.push(count(csvField(valueText(evaluator.value(tab.id, cellAddress({ row, col }))))));
    lines.push(fields.join(","));
  }
  return lines.length ? `${lines.join("\r\n")}\r\n` : "";
}

// eslint-disable-next-line no-control-regex
const XML_BAD = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
const xml = (text: string) => text.replace(XML_BAD, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Functions newer than the first xlsx files are named with a prefix there, or Excel shows #NAME?. */
function excelFormula(formula: string): string {
  return formula.slice(1).split(/("(?:[^"]|"")*")/).map((part, index) => (index % 2 ? part : part.replace(/\b(TEXTJOIN|CONCAT)\s*\(/gi, (_, name: string) => `_xlfn.${name.toUpperCase()}(`))).join("");
}

function numberFormatCode(format: SheetFormat): string | null {
  const decimals = format.decimals ?? (format.kind === "percent" || format.kind === "currency" || format.kind === "number" ? 2 : 0);
  const digits = decimals ? `.${"0".repeat(decimals)}` : "";
  if (format.kind === "number") return `#,##0${digits}`;
  if (format.kind === "percent") return `0${digits}%`;
  if (format.kind === "currency") return `"${format.currency ?? "USD"}" #,##0${digits}`;
  if (format.kind === "date") return "yyyy-mm-dd";
  return "@";
}

/** Tab names as a workbook allows them: at most 31 characters, each different. */
function sheetNames(tabs: readonly SheetTab[]): string[] {
  const names: string[] = [];
  for (const tab of tabs) {
    let name = tab.name.slice(0, 31), n = 2;
    while (names.some((one) => one.toLowerCase() === name.toLowerCase())) name = `${tab.name.slice(0, 27)} (${n++})`;
    names.push(name);
  }
  return names;
}

interface ZipEntry { name: string; data: Buffer }

function zip(entries: readonly ZipEntry[]): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8"), body = deflateRawSync(entry.data), sum = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(0, 10); local.writeUInt32LE(sum, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(20, 6); head.writeUInt16LE(0x0800, 8); head.writeUInt16LE(8, 10);
    head.writeUInt32LE(0, 12); head.writeUInt32LE(sum, 16); head.writeUInt32LE(body.length, 20); head.writeUInt32LE(entry.data.length, 24);
    head.writeUInt16LE(name.length, 28); head.writeUInt32LE(offset, 42);
    parts.push(local, name, body);
    central.push(head, name);
    offset += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

/** The whole sheet as an .xlsx workbook: every tab, its formulas with their computed values, column formats and widths.
 * Throws ExportTooBig. */
export function sheetXlsx(sheet: SheetState): Buffer {
  const evaluator = createEvaluator(sheet.tabs);
  const count = counter();
  const tabNames = sheet.tabs.map((tab) => tab.name);
  const bookNames = sheetNames(sheet.tabs);
  const renamed = (formula: string) => sheet.tabs.reduce((text, tab, i) => (bookNames[i] === tab.name ? text : renameSheetIn(text, tab.name, bookNames[i]!)), formula);
  const formats: string[] = [];
  const styleOf = (format: SheetFormat | undefined): number => {
    if (!format) return 0;
    const code = numberFormatCode(format)!;
    let index = formats.indexOf(code);
    if (index < 0) index = formats.push(code) - 1;
    return index + 1;
  };
  const sheets = sheet.tabs.map((tab) => {
    const used = usedRange(tab);
    const rows: string[] = [];
    for (let row = 0; row <= used.row; row++) {
      const cells: string[] = [];
      for (let col = 0; col <= used.col; col++) {
        const address = cellAddress({ row, col }), raw = tab.cells[address]?.v;
        if (raw === undefined) continue;
        const letter = address.replace(/[0-9]+$/, "");
        const style = styleOf(tab.formats?.[letter]);
        const s = style ? ` s="${style}"` : "";
        // Security: another app runs any formula it gets, so one that Sheets can't compute goes out as its text.
        if (isFormula(raw) && !plainFormula(raw, tabNames)) {
          cells.push(`<c r="${address}"${s} t="inlineStr"><is><t xml:space="preserve">${xml(raw)}</t></is></c>`);
          continue;
        }
        const value: CellValue = evaluator.value(tab.id, address);
        const formula = isFormula(raw) ? `<f>${xml(excelFormula(renamed(raw)))}</f>` : "";
        if (value instanceof FormulaError) cells.push(`<c r="${address}"${s} t="e">${formula}<v>${value.code}</v></c>`);
        else if (typeof value === "number") cells.push(`<c r="${address}"${s}>${formula}<v>${value}</v></c>`);
        else if (typeof value === "boolean") cells.push(`<c r="${address}"${s} t="b">${formula}<v>${value ? 1 : 0}</v></c>`);
        else if (formula) cells.push(`<c r="${address}"${s} t="str">${formula}<v>${xml(valueText(value))}</v></c>`);
        else cells.push(`<c r="${address}"${s} t="inlineStr"><is><t xml:space="preserve">${xml(valueText(value))}</t></is></c>`);
      }
      if (cells.length) rows.push(count(`<row r="${row + 1}">${cells.join("")}</row>`));
    }
    const widths = Object.entries(tab.widths ?? {}).map(([letter, px]) => [columnIndex(letter)! + 1, px] as const).sort((a, b) => a[0] - b[0]);
    const cols = widths.length ? `<cols>${widths.map(([n, px]) => `<col min="${n}" max="${n}" width="${Math.round((px / 7) * 100) / 100}" customWidth="1"/>`).join("")}</cols>` : "";
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${cols}<sheetData>${rows.join("")}</sheetData></worksheet>`;
  });
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
    + (formats.length ? `<numFmts count="${formats.length}">${formats.map((code, i) => `<numFmt numFmtId="${164 + i}" formatCode="${xml(code)}"/>`).join("")}</numFmts>` : "")
    + `<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>`
    + `<borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>`
    + `<cellXfs count="${formats.length + 1}"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>${formats.map((_, i) => `<xf numFmtId="${164 + i}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`).join("")}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>`
    + bookNames.map((name, i) => `<sheet name="${xml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("") + `</sheets></workbook>`;
  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + sheet.tabs.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")
    + `<Relationship Id="rId${sheet.tabs.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  const types = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>`
    + `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>`
    + sheet.tabs.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("") + `</Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  return zip([
    { name: "[Content_Types].xml", data: Buffer.from(types) },
    { name: "_rels/.rels", data: Buffer.from(rels) },
    { name: "xl/workbook.xml", data: Buffer.from(workbook) },
    { name: "xl/_rels/workbook.xml.rels", data: Buffer.from(workbookRels) },
    { name: "xl/styles.xml", data: Buffer.from(styles) },
    ...sheets.map((body, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from(body) })),
  ]);
}

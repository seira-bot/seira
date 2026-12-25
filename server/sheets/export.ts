import { createEvaluator, FormulaError, isFormula, plainFormula, renameSheetIn, valueText, type CellValue } from "../../shared/sheet-formula.ts";
import { xml } from "../office-xml.ts";
import { zipFiles } from "../zip-write.ts";
import { cellAddress, columnIndex, csvField, usedRange, type SheetFill, type SheetFormat, type SheetState, type SheetStyle, type SheetTab } from "../../shared/sheet.ts";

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

const FILL_RGB: Record<SheetFill, string> = { gray: "FFEDEDED", yellow: "FFFFF1A8", orange: "FFFFD9B8", pink: "FFFFD1DC", green: "FFCDEFC4", blue: "FFCFE3FF", purple: "FFE3D4FA" };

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

/** The rows and columns that stay in view. */
function paneOf(tab: SheetTab): string {
  const { rows = 0, columns = 0 } = tab.frozen ?? {};
  if (!rows && !columns) return "";
  const pane = rows && columns ? "bottomRight" : rows ? "bottomLeft" : "topRight";
  return `<sheetViews><sheetView workbookViewId="0"><pane${columns ? ` xSplit="${columns}"` : ""}${rows ? ` ySplit="${rows}"` : ""} topLeftCell="${cellAddress({ row: rows, col: columns })}" activePane="${pane}" state="frozen"/></sheetView></sheetViews>`;
}

/** The whole sheet as an .xlsx workbook: every tab, its formulas with their computed values, column formats and widths.
 * Throws ExportTooBig. */
export function sheetXlsx(sheet: SheetState): Buffer {
  const evaluator = createEvaluator(sheet.tabs);
  const count = counter();
  const tabNames = sheet.tabs.map((tab) => tab.name);
  const bookNames = sheetNames(sheet.tabs);
  const renamed = (formula: string) => sheet.tabs.reduce((text, tab, i) => (bookNames[i] === tab.name ? text : renameSheetIn(text, tab.name, bookNames[i]!)), formula);
  const formats: string[] = [], fills: SheetFill[] = [], looks: string[] = [];
  const indexIn = <T>(list: T[], one: T): number => (list.includes(one) ? list.indexOf(one) : list.push(one) - 1);
  const styleOf = (format: SheetFormat | undefined, style: SheetStyle | undefined): number => {
    if (!format && !style) return 0;
    const numFmt = format ? 164 + indexIn(formats, numberFormatCode(format)!) : 0;
    const fill = style?.fill ? 2 + indexIn(fills, style.fill) : 0;
    const look = `<xf numFmtId="${numFmt}" fontId="${style?.bold ? 1 : 0}" fillId="${fill}" borderId="0" xfId="0"${format ? ' applyNumberFormat="1"' : ""}${style?.bold ? ' applyFont="1"' : ""}${fill ? ' applyFill="1"' : ""}`
      + (style?.align ? ` applyAlignment="1"><alignment horizontal="${style.align}"/></xf>` : "/>");
    return indexIn(looks, look) + 1;
  };
  const sheets = sheet.tabs.map((tab) => {
    const used = usedRange(tab);
    const rows: string[] = [];
    for (let row = 0; row <= used.row; row++) {
      const cells: string[] = [];
      for (let col = 0; col <= used.col; col++) {
        const address = cellAddress({ row, col }), raw = tab.cells[address]?.v, look = tab.styles?.[address];
        if (!raw && !look) continue;
        const letter = address.replace(/[0-9]+$/, "");
        const style = styleOf(tab.formats?.[letter], look);
        const s = style ? ` s="${style}"` : "";
        if (!raw) {
          cells.push(`<c r="${address}"${s}/>`);
          continue;
        }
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
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${paneOf(tab)}${cols}<sheetData>${rows.join("")}</sheetData></worksheet>`;
  });
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
    + (formats.length ? `<numFmts count="${formats.length}">${formats.map((code, i) => `<numFmt numFmtId="${164 + i}" formatCode="${xml(code)}"/>`).join("")}</numFmts>` : "")
    + `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>`
    + `<fills count="${fills.length + 2}"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${fills.map((fill) => `<fill><patternFill patternType="solid"><fgColor rgb="${FILL_RGB[fill]}"/><bgColor indexed="64"/></patternFill></fill>`).join("")}</fills>`
    + `<borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>`
    + `<cellXfs count="${looks.length + 1}"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>${looks.join("")}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>`
    + bookNames.map((name, i) => `<sheet name="${xml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("") + `</sheets></workbook>`;
  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + sheet.tabs.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")
    + `<Relationship Id="rId${sheet.tabs.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  const types = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>`
    + `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>`
    + sheet.tabs.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("") + `</Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  return zipFiles([
    { name: "[Content_Types].xml", data: Buffer.from(types) },
    { name: "_rels/.rels", data: Buffer.from(rels) },
    { name: "xl/workbook.xml", data: Buffer.from(workbook) },
    { name: "xl/_rels/workbook.xml.rels", data: Buffer.from(workbookRels) },
    { name: "xl/styles.xml", data: Buffer.from(styles) },
    ...sheets.map((body, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from(body) })),
  ], { deflate: true });
}

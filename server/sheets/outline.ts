import { createEvaluator, isFormula, valueText } from "../../shared/sheet-formula.ts";
import { cellAddress, columnName, filledCount, parseCellAddress, SHEET_LIMITS as L, type CellPosition, type SheetFormat, type SheetState, type SheetStyle, type SheetTab } from "../../shared/sheet.ts";

const SHOWN = 300;
/** Security: a value with a line break or a | is shown quoted, so it can't pass for other cells, rows or @seq marks. */
const quoted = (text: string) => (/[\r\n|]/.test(text) ? JSON.stringify(text) : text);
const formatText = (format: SheetFormat) => [format.kind, format.currency, format.decimals !== undefined ? `${format.decimals} decimals` : undefined].filter(Boolean).join(" ");

const STYLES_SHOWN = 20;
const styleText = (style: SheetStyle) => [style.bold ? "bold" : undefined, style.fill ? `${style.fill} fill` : undefined, style.align].filter(Boolean).join(" ");

/** Styled cells as ranges, such as `A1:F1 bold gray fill`: a run in one row, joined with the same run in the rows below. */
export function styleRanges(tab: Pick<SheetTab, "styles">): string[] {
  const cells = Object.entries(tab.styles ?? {}).map(([address, style]) => ({ at: parseCellAddress(address)!, look: styleText(style) }));
  cells.sort((a, b) => a.at.row - b.at.row || a.at.col - b.at.col);
  const runs: Array<{ from: CellPosition; to: CellPosition; look: string }> = [];
  for (const { at, look } of cells) {
    const last = runs.at(-1);
    if (last && last.look === look && last.to.row === at.row && last.to.col === at.col - 1) last.to = at;
    else runs.push({ from: at, to: at, look });
  }
  const open = new Map<string, (typeof runs)[number]>(), ranges: typeof runs = [];
  for (const run of runs) {
    const key = `${run.from.col}:${run.to.col}:${run.look}`, above = open.get(key);
    if (above && above.to.row === run.from.row - 1) above.to = run.to;
    else {
      open.set(key, run);
      ranges.push(run);
    }
  }
  return ranges.map(({ from, to, look }) => `${cellAddress(from)}${from.row === to.row && from.col === to.col ? "" : `:${cellAddress(to)}`} ${look}`);
}

export interface SheetView {
  text: string;
  /** Filled cells shown. */
  cells: number;
  /** True when every filled cell of every tab is in the text. */
  whole: boolean;
}

/** A tab's head line: id, name, size, the used part, its column formats and its styled cells. */
export function tabLine(tab: SheetTab, seq = false): string {
  const formats = Object.entries(tab.formats ?? {}).map(([letter, format]) => `${letter} ${formatText(format)}`);
  const styles = styleRanges(tab);
  const shown = styles.slice(0, STYLES_SHOWN).join(", "), more = styles.length > STYLES_SHOWN ? ` and ${styles.length - STYLES_SHOWN} more` : "";
  const { rows = 0, columns = 0 } = tab.frozen ?? {};
  const held = [rows ? `${rows} rows` : "", columns ? `${columns} columns` : ""].filter(Boolean).join(" and ");
  return `Tab ${tab.id} ${JSON.stringify(tab.name)}${seq ? ` @${tab.seq}` : ""}: ${tab.rows} rows × ${tab.columns} columns, ${filledCount(tab)} filled${formats.length ? `; formats ${formats.join(", ")}` : ""}${shown ? `; styles ${shown}${more}` : ""}${held ? `; the first ${held} stay in view` : ""}`;
}

/** Cells as a bot reads them: one line per row that holds something, `row| A: value | B: =formula → value`. With seq, each
 * cell ends with its own @seq. Cells are shown from `from` until `L.readCells` of them. */
export function sheetView(sheet: SheetState, options: { tab?: SheetTab; from?: { row: number; col: number }; to?: { row: number; col: number }; seq?: boolean } = {}): SheetView {
  const evaluator = createEvaluator(sheet.tabs);
  const lines: string[] = [];
  let shown = 0, cutShort = false, cutText = false;
  const one = Boolean(options.from && options.to && options.from.row === options.to.row && options.from.col === options.to.col);
  const cut = (text: string, tabId: string, address: string) => {
    if (one || text.length <= SHOWN) return quoted(text);
    cutText = true;
    return `${quoted(text.slice(0, SHOWN))}… (${text.length} characters; read tab ${tabId} range ${address} to see it whole)`;
  };
  for (const tab of options.tab ? [options.tab] : sheet.tabs) {
    lines.push(tabLine(tab, options.seq));
    const rows = new Map<number, Array<[number, string]>>();
    for (const [address, cell] of Object.entries(tab.cells)) {
      // A part read shows a cleared cell too, with its @seq, so a write over it can carry a seen that covers it.
      if (cell.v === "" && !options.seq) continue;
      const p = parseCellAddress(address)!;
      if (options.from && (p.row < options.from.row || p.col < options.from.col)) continue;
      if (options.to && (p.row > options.to.row || p.col > options.to.col)) continue;
      const list = rows.get(p.row) ?? [];
      list.push([p.col, address]);
      rows.set(p.row, list);
    }
    for (const row of [...rows.keys()].sort((a, b) => a - b)) {
      const cells = rows.get(row)!.sort((a, b) => a[0] - b[0]);
      if (shown + cells.length > L.readCells) {
        cutShort = true;
        lines.push(`… more from row ${row + 1}: read again with range A${row + 1}:${columnName(tab.columns - 1)}${tab.rows}${options.tab || sheet.tabs.length > 1 ? ` and tab ${tab.id}` : ""}.`);
        break;
      }
      shown += cells.length;
      lines.push(`${row + 1}| ${cells.map(([col, address]) => {
        const cell = tab.cells[address]!;
        const value = cell.v === "" ? "(cleared)" : isFormula(cell.v) ? `${cut(cell.v, tab.id, address)} → ${cut(valueText(evaluator.value(tab.id, address)), tab.id, address)}` : cut(cell.v, tab.id, address);
        return `${columnName(col)}: ${value}${options.seq ? ` @${cell.seq}` : ""}`;
      }).join(" | ")}`);
    }
    if (cutShort) break;
  }
  const total = sheet.tabs.reduce((n, tab) => n + filledCount(tab), 0);
  return { text: lines.join("\n"), cells: shown, whole: !options.tab && !options.from && !options.to && !cutShort && !cutText && shown === total };
}


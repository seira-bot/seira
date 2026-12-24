import type { Node } from "prosemirror-model";
import { TextSelection, type EditorState, type Transaction } from "prosemirror-state";

import { N } from "./document-schema";

export interface Cell {
  table: Node;
  /** Where the table starts in the document. */
  pos: number;
  row: number;
  column: number;
  rows: number;
  columns: number;
  /** Where a cell starts in the document. */
  at(row: number, column: number): number;
}

export function tableCell(doc: Node, pos: number, row: number, column: number): Cell | null {
  const table = doc.nodeAt(pos);
  if (table?.type !== N.table) return null;
  const at = (r: number, c: number) => {
    let here = pos + 1;
    for (let i = 0; i < r; i += 1) here += table.child(i).nodeSize;
    here += 1;
    for (let i = 0; i < c; i += 1) here += table.child(r).child(i).nodeSize;
    return here;
  };
  return { table, pos, row, column, rows: table.childCount, columns: table.child(0).childCount, at };
}

/** The table cell the caret or the first selected cell is in. */
export function cellAt(state: EditorState): Cell | null {
  const { $from } = state.selection;
  if ($from.depth < 2 || $from.node(1).type !== N.table) return null;
  return tableCell(state.doc, $from.before(1), $from.index(1), $from.index(2));
}

const blank = () => N.table_cell!.create();
const caretIn = (tr: Transaction, pos: number, row: number, column: number): Transaction => {
  const cell = tableCell(tr.doc, pos, row, column);
  return cell ? tr.setSelection(TextSelection.near(tr.doc.resolve(cell.at(row, column) + 1))) : tr;
};

/** Adds a row before `row`, empty or a copy of the row `from`, and puts the caret in it. */
export function addRow(tr: Transaction, cell: Cell, row: number, from?: number): Transaction {
  let at = cell.pos + 1;
  for (let i = 0; i < row; i += 1) at += cell.table.child(i).nodeSize;
  tr.insert(at, from === undefined ? N.table_row!.create(null, Array.from({ length: cell.columns }, blank)) : cell.table.child(from).copy(cell.table.child(from).content));
  return caretIn(tr, cell.pos, row, from === undefined ? 0 : cell.column);
}

export function addColumn(tr: Transaction, cell: Cell, column: number, from?: number): Transaction {
  for (let row = cell.rows - 1; row >= 0; row -= 1) tr.insert(cell.at(row, column), from === undefined ? blank() : cell.table.child(row).child(from));
  return caretIn(tr, cell.pos, cell.row, column);
}

const deleteTable = (tr: Transaction, cell: Cell): Transaction => {
  const alone = tr.doc.childCount === 1;
  if (alone) tr.replaceWith(cell.pos, cell.pos + cell.table.nodeSize, N.paragraph!.create());
  else tr.delete(cell.pos, cell.pos + cell.table.nodeSize);
  return tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(cell.pos + 1, tr.doc.content.size)), -1));
};

/** Taking the last row or the last column away takes the table away. */
export function deleteRow(tr: Transaction, cell: Cell): Transaction {
  if (cell.rows === 1) return deleteTable(tr, cell);
  const at = cell.at(cell.row, 0) - 1;
  tr.delete(at, at + cell.table.child(cell.row).nodeSize);
  return caretIn(tr, cell.pos, Math.min(cell.row, cell.rows - 2), cell.column);
}

export function deleteColumn(tr: Transaction, cell: Cell): Transaction {
  if (cell.columns === 1) return deleteTable(tr, cell);
  for (let row = cell.rows - 1; row >= 0; row -= 1) { const at = cell.at(row, cell.column); tr.delete(at, at + cell.table.child(row).child(cell.column).nodeSize); }
  return caretIn(tr, cell.pos, cell.row, Math.min(cell.column, cell.columns - 2));
}

/** The chat card a bot's change to a sheet shows. */
export interface SheetCardData {
  sheetId: string;
  title: string;
  /** The sheet's change this card shows. */
  seq: number;
  /** Cells the change wrote or cleared. */
  cells: number;
  /** Tabs, rows and columns it added, removed or renamed. */
  shape: number;
  /** Names the change for `POST /api/sheets/writes/:writeId/undo`. Not there when it can't be taken back. */
  writeId?: string;
  /** Set after a person picks Undo: what it brought back, and what stayed because someone changed it since. */
  undone?: { restored: number; skipped: number };
}

export interface SheetMessageFields {
  sheetCard?: SheetCardData;
}

/** A sheet changed or went away. `sheetSeq` is the sheet's own `seq`: fetch it again when it is newer. */
export type SheetFrame =
  | { kind: "sheet.changed"; sheetId: string; threadId: string; sheetSeq: number }
  | { kind: "sheet.deleted"; sheetId: string; threadId: string };

/** The chat card a bot's change to a document shows. `undone` is set after a person picks Undo. */
export interface DocumentCardData {
  documentId: string;
  title: string;
  /** The document's change this card shows. */
  seq: number;
  /** Names every write the card counts, for Undo. Absent on a new document's card and on cards made before Undo. */
  writeId?: string;
  added: number;
  changed: number;
  removed: number;
  /** How many blocks came back, and how many stay because they changed since. A title counts as one. */
  undone?: { restored: number; skipped: number };
}

export interface DocumentMessageFields {
  documentCard?: DocumentCardData;
}

/** A document changed or went away. `documentSeq` is the document's own `seq`: fetch it again when it is newer. */
export type DocumentFrame =
  | { kind: "document.changed"; documentId: string; threadId: string; documentSeq: number }
  | { kind: "document.deleted"; documentId: string; threadId: string }
  /** Guests can or can no longer edit the document, or a change waits for its owner. Read its `/guests` again. */
  | { kind: "document.guests"; documentId: string; threadId: string };

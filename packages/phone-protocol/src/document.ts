/** The chat card a bot's change to a document shows. */
export interface DocumentCardData {
  documentId: string;
  title: string;
  /** The document's change this card shows. */
  seq: number;
  added: number;
  changed: number;
  removed: number;
}

export interface DocumentMessageFields {
  documentCard?: DocumentCardData;
}

/** A document changed or went away. `documentSeq` is the document's own `seq`: fetch it again when it is newer. */
export type DocumentFrame =
  | { kind: "document.changed"; documentId: string; threadId: string; documentSeq: number }
  | { kind: "document.deleted"; documentId: string; threadId: string };

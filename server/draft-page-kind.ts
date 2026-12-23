import type { AppDocs } from "./app-docs.ts";

export interface DraftPageKind {
  whiteboard: boolean;
  /** The folder the page was read from: the same folder shown twice in one conversation is the same whiteboard. */
  folder?: string;
}

/** The data block of skills/whiteboard/board.html. */
const BOARD_DATA = /<script\b(?=[^>]*\bid=["']?board-data\b)(?=[^>]*\btype=["']?application\/json\b)[^>]*>/i;
const REMEMBERED = 2_000;

/** Whether a page a bot showed is a whiteboard made from the whiteboard skill's board.html. A document is named by its
 * content, so what one was found to be never changes. */
export function createDraftPageKind(docs: Pick<AppDocs, "read">): (doc: string) => DraftPageKind {
  const known = new Map<string, DraftPageKind>();
  return (doc) => {
    const seen = known.get(doc);
    if (seen) return seen;
    const stored = docs.read(doc);
    if (!stored) return { whiteboard: false };
    const kind: DraftPageKind = {
      whiteboard: stored.source === "html" && stored.data?.format !== "jsx" && BOARD_DATA.test(stored.html),
      ...(stored.data?.folder ? { folder: stored.data.folder } : {}),
    };
    known.set(doc, kind);
    if (known.size > REMEMBERED) known.delete(known.keys().next().value!);
    return kind;
  };
}

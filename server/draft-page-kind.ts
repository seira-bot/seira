import type { AppDocs } from "./app-docs.ts";

export interface DraftPageKind {
  whiteboard: boolean;
  /** The folder the page was read from: the same folder shown twice in one conversation is the same whiteboard. */
  folder?: string;
}

/** Security: a bot writes this text, so the length of a tag is bounded: an open one must not be searched to the end of
 * the page again and again. */
const SCRIPT_TAG = /<script\b[^>]{0,200}>/gi;
const REMEMBERED = 2_000;

/** Whether the page has the data block of skills/whiteboard/board.html. */
function hasBoardData(html: string): boolean {
  for (const [tag] of html.matchAll(SCRIPT_TAG)) {
    if (/\bid=["']?board-data\b/i.test(tag) && /\btype=["']?application\/json\b/i.test(tag)) return true;
  }
  return false;
}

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
      whiteboard: stored.source === "html" && stored.data?.format !== "jsx" && hasBoardData(stored.html),
      ...(stored.data?.folder ? { folder: stored.data.folder } : {}),
    };
    known.set(doc, kind);
    if (known.size > REMEMBERED) known.delete(known.keys().next().value!);
    return kind;
  };
}

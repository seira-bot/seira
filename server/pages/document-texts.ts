// The texts of a document's blocks as a page shows them, with their formatting read.
import type { DocumentBlockContent } from "../../shared/document.ts";
import { parseInline } from "../../shared/document-inline.ts";
import type { Piece, ShownText } from "./copy-secrets.ts";

/** Reading formatted text holds up everyone on this server, so past this many milliseconds the rest shows as it was typed. */
const PARSE_MS = 1_000;

/** The texts of each block: a table's are rows of cells. */
export type DocumentTexts = ReadonlyArray<ShownText | ShownText[][]>;

export const asTyped = (text: string, col = 0): ShownText => ({ text, pieces: [{ text, marks: [] }], col });
const FORMATTED: ReadonlySet<string> = new Set(["heading", "paragraph", "bullet", "numbered", "todo", "quote"]);

export function readDocument(blocks: readonly DocumentBlockContent[], ms = PARSE_MS): DocumentTexts {
  const until = performance.now() + ms;
  const read = (source: string, col: number): ShownText => {
    if (performance.now() > until) return asTyped(source, col);
    const pieces = parseInline(source).map((one): Piece => {
      if ("text" in one) return one;
      const picture = /^!\[(.*)\]\(/s.exec(one.raw);
      // A formula and an HTML tag show as they were typed.
      return picture ? { text: picture[1]!, marks: [], picture: true } : { text: one.raw, marks: [] };
    });
    return { text: pieces.map((one) => one.text).join(""), pieces, col };
  };
  return blocks.map((block) => (block.type === "table" ? (block.rows ?? []).map((row) => row.map(read))
    : FORMATTED.has(block.type) ? read(block.text ?? "", 0) : asTyped(block.text ?? "")));
}

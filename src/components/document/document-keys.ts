import type { DocumentBlock, DocumentBlockContent, DocumentBlockType, DocumentOp } from "../../../shared/document";

const LISTS: ReadonlySet<DocumentBlockType> = new Set(["bullet", "numbered", "todo"]);
export const isList = (type: DocumentBlockType) => LISTS.has(type);
/** Blocks a person types into as one text. */
export const isText = (type: DocumentBlockType) => type !== "divider" && type !== "table";

/** What typing at the start of a plain paragraph turns it into, Markdown style: "# ", "- ", "1. ", "[] ", "> ", "```". */
export function shortcut(text: string): { set: Partial<DocumentBlockContent> & { type: DocumentBlockType }; rest: string } | null {
  const match = /^(#{1,3} |[-*] |1[.)] |\[ ?\] |\[x\] |> |```)/.exec(text);
  if (!match) return null;
  const mark = match[1]!, rest = text.slice(mark.length);
  if (mark.startsWith("#")) return { set: { type: "heading", level: (mark.length - 1) as 1 | 2 | 3 }, rest };
  if (mark === "- " || mark === "* ") return { set: { type: "bullet" }, rest };
  if (mark.startsWith("1")) return { set: { type: "numbered" }, rest };
  if (mark.startsWith("[")) return { set: { type: "todo", checked: mark === "[x] " }, rest };
  if (mark === "> ") return { set: { type: "quote" }, rest };
  return { set: { type: "code" }, rest };
}

/** The block Enter makes after this one: a list goes on as the same list, anything else as a paragraph. */
export function nextBlock(block: DocumentBlockContent, text: string): DocumentBlockContent {
  if (isList(block.type)) return { type: block.type, text, ...(block.indent ? { indent: block.indent } : {}), ...(block.type === "todo" ? { checked: false } : {}) };
  return { type: "paragraph", text };
}

/** Enter in a text block, the caret at `at`: splits it in two, or ends an empty list item as a paragraph. Both halves
 * go in the ops, so a refused split leaves the block whole. */
export function splitOps(block: DocumentBlock, text: string, at: number): { ops: DocumentOp[]; caretInNew: boolean } {
  if (isList(block.type) && text === "") {
    return { ops: [{ op: "update", id: block.id, set: { type: "paragraph" } }], caretInNew: false };
  }
  const before = text.slice(0, at), after = text.slice(at);
  return { ops: [{ op: "update", id: block.id, set: { text: before } }, { op: "insert", after: block.id, block: nextBlock(block, after) }], caretInNew: true };
}

/** Numbers of numbered items, counting again after anything that is not one at the same depth or deeper. */
export function listNumbers(blocks: readonly DocumentBlock[]): Map<string, number> {
  const numbers = new Map<string, number>();
  const counts: number[] = [];
  for (const block of blocks) {
    if (block.type !== "numbered") {
      if (!isList(block.type)) counts.length = 0;
      continue;
    }
    const depth = block.indent ?? 0;
    counts.length = depth + 1;
    counts[depth] = (counts[depth] ?? 0) + 1;
    numbers.set(block.id, counts[depth]!);
  }
  return numbers;
}

import type { DocumentBlockContent, DocumentBlockType } from "../../../shared/document";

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

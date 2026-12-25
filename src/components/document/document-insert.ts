import type { DocumentBlockContent } from "../../../shared/document";
import { t } from "@/lib/i18n";

export type TypeKey = "paragraph" | "heading1" | "heading2" | "heading3" | "bullet" | "numbered" | "todo" | "quote" | "code" | "divider" | "table" | "image";

export interface InsertItem { key: TypeKey; block: DocumentBlockContent; sign?: string; group: "text" | "more" }

export const INSERT: readonly InsertItem[] = [
  { key: "heading1", block: { type: "heading", level: 1 }, sign: "#", group: "text" },
  { key: "heading2", block: { type: "heading", level: 2 }, sign: "##", group: "text" },
  { key: "bullet", block: { type: "bullet" }, sign: "-", group: "text" },
  { key: "numbered", block: { type: "numbered" }, sign: "1.", group: "text" },
  { key: "todo", block: { type: "todo" }, sign: "[]", group: "text" },
  { key: "table", block: { type: "table", rows: [["", "", ""], ["", "", ""], ["", "", ""]] }, group: "more" },
  { key: "image", block: { type: "image" }, group: "more" },
  { key: "quote", block: { type: "quote" }, sign: ">", group: "more" },
  { key: "code", block: { type: "code" }, sign: "```", group: "more" },
  { key: "divider", block: { type: "divider" }, sign: "---", group: "more" },
];

export const TURN_INTO: readonly { key: TypeKey; block: DocumentBlockContent }[] = [
  { key: "paragraph", block: { type: "paragraph" } },
  { key: "heading1", block: { type: "heading", level: 1 } },
  { key: "heading2", block: { type: "heading", level: 2 } },
  { key: "heading3", block: { type: "heading", level: 3 } },
  { key: "bullet", block: { type: "bullet" } },
  { key: "numbered", block: { type: "numbered" } },
  { key: "todo", block: { type: "todo" } },
  { key: "quote", block: { type: "quote" } },
  { key: "code", block: { type: "code" } },
];

/** What the menu shows for the letters after "/": by its name, or by its sign. */
export function insertItems(query: string): InsertItem[] {
  const wanted = query.trim().toLocaleLowerCase();
  if (!wanted) return [...INSERT];
  return INSERT.filter(({ key, sign, block }) => {
    const words = `${t(`document.type.${key}`)} ${block.type}`.toLocaleLowerCase().split(/[\s-]+/);
    return sign === wanted || words.some((_word, at) => words.slice(at).join(" ").startsWith(wanted));
  });
}

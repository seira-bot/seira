import { DOMSerializer, Fragment, Slice, type Node, type ResolvedPos } from "prosemirror-model";

import { DOCUMENT_LIMITS, type DocumentBlockContent } from "../../../shared/document";
import { shortcut } from "./document-keys";
import { N, blockNode, documentSchema } from "./document-schema";

const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
const RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** Plain text as blocks: each line is one, and Markdown signs at its start say which kind. */
export function textBlocks(text: string): DocumentBlockContent[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n"), blocks: DocumentBlockContent[] = [];
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at]!;
    if (!line.trim()) continue;
    const fence = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/.exec(line);
    if (fence) {
      const end = lines.findIndex((one, index) => index > at && one.trim() === fence[1]);
      const last = end < 0 ? lines.length : end;
      blocks.push({ type: "code", text: lines.slice(at + 1, last).join("\n"), ...(fence[2] ? { language: fence[2].slice(0, DOCUMENT_LIMITS.language) } : {}) });
      at = last;
      continue;
    }
    if (line.includes("|") && lines[at + 1]?.includes("-") && RULE.test(lines[at + 1]!) && cells(line).length === cells(lines[at + 1]!).length) {
      const rows = [cells(line)];
      let next = at + 2;
      for (; next < lines.length && lines[next]!.includes("|") && lines[next]!.trim(); next += 1) rows.push(cells(lines[next]!));
      const width = rows[0]!.length;
      blocks.push({ type: "table", rows: rows.map((row) => Array.from({ length: width }, (_, column) => row[column] ?? "")) });
      at = next - 1;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { blocks.push({ type: "divider" }); continue; }
    const space = /^[\t ]*/.exec(line)![0].replace(/\t/g, "    ").length;
    const body = line.trim();
    const box = /^[-*+] \[([ xX])\] /.exec(body), numbered = /^\d{1,9}[.)] /.exec(body), bullet = /^[-*+•] /.exec(body);
    const indent = Math.min(4, Math.floor(space / 2));
    const list = (type: "bullet" | "numbered" | "todo", mark: number) => blocks.push({ type, text: body.slice(mark), ...(indent ? { indent } : {}), ...(box ? { checked: box[1] !== " " } : {}) });
    if (box) list("todo", box[0].length);
    else if (numbered) list("numbered", numbered[0].length);
    else if (bullet) list("bullet", bullet[0].length);
    else {
      const turned = body.startsWith("```") ? null : shortcut(body);
      blocks.push(turned ? { ...turned.set, text: turned.rest } : { type: "paragraph", text: body });
    }
  }
  return blocks;
}

/** One line goes into the text at the caret; more lines become blocks. */
export function pastedText(text: string, $context: ResolvedPos, plain: boolean): Slice {
  if ($context.parent.type === N.code) return new Slice(Fragment.from(text ? documentSchema.text(text.replace(/\r\n?/g, "\n")) : null), 0, 0);
  const oneText = $context.parent.type === N.table_cell || $context.parent.type === N.image;
  if (plain || oneText) {
    const lines = text.replace(/\r\n?/g, "\n").split("\n").filter((line) => line.trim());
    if (oneText) return new Slice(Fragment.from(lines.length ? documentSchema.text(lines.join(" ")) : null), 0, 0);
    const list = lines.map((line) => N.paragraph!.create(null, documentSchema.text(line)));
    return new Slice(Fragment.from(list), list.length ? 1 : 0, list.length ? 1 : 0);
  }
  const list = textBlocks(text).map((block) => blockNode(block, null));
  const open = (node: Node | undefined) => (node?.type === N.paragraph ? 1 : 0);
  return new Slice(Fragment.from(list), open(list[0]), open(list.at(-1)));
}

/** Other apps nest their lists and wrap text in boxes. A document is a flat list of blocks, so the lists are laid flat. */
export function pastedHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("style, script, meta, title, link, colgroup").forEach((node) => node.remove());
  const flatten = (list: Element, depth: number): HTMLElement[] => [...list.children].flatMap((item) => {
    if (item.matches("ul, ol")) return flatten(item, depth + 1);
    const inner = [...item.querySelectorAll(":scope > ul, :scope > ol")], box = item.querySelector("input[type=checkbox]");
    const nested = inner.flatMap((one) => { one.remove(); return flatten(one, depth + 1); });
    const line = doc.createElement("div");
    const todo = box !== null || item.getAttribute("role") === "checkbox" || item.hasAttribute("data-checked");
    line.dataset.blockType = todo ? "todo" : list.matches("ol") ? "numbered" : "bullet";
    line.dataset.indent = String(Math.min(4, depth));
    if (todo) line.dataset.checked = String(box ? box.hasAttribute("checked") : (item.getAttribute("aria-checked") ?? item.getAttribute("data-checked")) === "true");
    box?.remove();
    line.append(...unwrap(item));
    return [line, ...nested];
  });
  const unwrap = (box: Element): ChildNode[] => {
    const parts = [...box.querySelectorAll(":scope > p, :scope > div")];
    parts.forEach((part, index) => part.replaceWith(...(index ? [doc.createElement("br")] : []), ...part.childNodes));
    return [...box.childNodes];
  };
  for (;;) {
    const outer = [...doc.querySelectorAll<HTMLElement>("ul, ol")].filter((one) => !one.parentElement?.closest("ul, ol"));
    if (!outer.length) break;
    for (const list of outer) list.replaceWith(...flatten(list, Number(list.dataset.indent) || 0));
  }
  doc.querySelectorAll("blockquote, td, th").forEach((node) => { unwrap(node); });
  return doc.body.innerHTML;
}

/** Pasted blocks are new ones, also when they came from this document. A picture that this document does not keep would be
 * refused by the server, so its caption alone is pasted. */
export function pastedBlocks(slice: Slice, hasPicture: (attachment: string) => boolean): Slice {
  const list: Node[] = [];
  slice.content.forEach((node) => list.push(node.type === N.image && !hasPicture(node.attrs.attachment as string) ? N.paragraph!.create(null, node.content) : node.type.spec.attrs?.id ? node.type.create({ ...node.attrs, id: null }, node.content, node.marks) : node));
  return new Slice(Fragment.from(list), slice.openStart, slice.openEnd);
}

/** What a copy puts on the clipboard for other apps: real lists and plain table cells, without the editor's own marks. */
class ClipboardSerializer extends DOMSerializer {
  override serializeFragment(fragment: Fragment, options?: { document?: Document }, target?: HTMLElement | DocumentFragment): HTMLElement | DocumentFragment {
    const out = super.serializeFragment(fragment, options, target);
    for (const list of [...out.children].filter((one) => one.matches("ul, ol"))) {
      const before = list.previousElementSibling;
      if (before && before.tagName === list.tagName && (before as HTMLElement).dataset.indent === (list as HTMLElement).dataset.indent) { before.append(...list.childNodes); list.remove(); }
    }
    return out;
  }
}
const item = (tag: "ul" | "ol") => (node: Node) => {
  const depth = node.attrs.indent as number;
  return [tag, { "data-indent": String(depth), ...(depth ? { style: `margin-left:${depth * 24}px` } : {}) }, ["li", node.type === N.todo ? { "data-checked": String(node.attrs.checked) } : {}, 0]] as const;
};
export const clipboardSerializer = new ClipboardSerializer({
  ...DOMSerializer.nodesFromSchema(documentSchema),
  paragraph: () => ["p", 0], quote: () => ["blockquote", 0], divider: () => ["hr"],
  heading: (node) => [`h${String(node.attrs.level)}`, 0],
  code: (node) => ["pre", { "data-language": node.attrs.language as string }, ["code", 0]],
  bullet: item("ul"), numbered: item("ol"), todo: item("ul"),
  table: () => ["table", ["tbody", 0]], table_cell: () => ["td", 0],
}, DOMSerializer.marksFromSchema(documentSchema));

/** Plain text of a copy: one line a block, a table row's cells between tabs. */
export function copiedText(slice: Slice): string {
  const lines: string[] = [];
  const inline = (node: Node) => node.textBetween(0, node.content.size, "\n", (leaf) => leaf.type.spec.leafText?.(leaf) ?? "");
  slice.content.forEach((node) => {
    if (node.type === N.table) node.forEach((row) => { const list: string[] = []; row.forEach((one) => list.push(inline(one))); lines.push(list.join("\t")); });
    else if (node.isText) lines.push(node.text ?? "");
    else lines.push(inline(node));
  });
  return slice.content.firstChild?.isInline ? lines.join("") : lines.join("\n");
}

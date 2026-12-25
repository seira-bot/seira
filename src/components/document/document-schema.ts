import { Fragment, Schema, type Attrs, type Mark, type MarkType, type Node } from "prosemirror-model";

import { DOCUMENT_LIMITS, type DocumentBlockContent } from "../../../shared/document";
import { parseInline, writeInline, type InlineMark, type InlinePiece } from "../../../shared/document-inline";

/** Security: only these addresses become a link that a click can open. */
export const SAFE_LINK = /^(?:https?:\/\/|mailto:)/i;

const level = (value: unknown): 1 | 2 | 3 => (value === 2 || value === 3 ? value : 1);
const indentOf = (dom: HTMLElement): number => Math.max(0, Math.min(4, Number(dom.dataset.indent) || 0));
const box = (node: Node, kind: string, extra: Record<string, string> = {}) => ({ "data-document-block": String(node.attrs.id ?? ""), "data-block-type": kind, dir: "auto", ...extra });
const id = { id: { default: null as string | null } };

export const pictureAddress = (attachment: string) => `/api/attachments/${encodeURIComponent(attachment)}`;

/** One text surface for the whole document: a flat list of blocks, as `shared/document.ts` keeps them. */
export const documentSchema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      group: "block", content: "inline*", attrs: id,
      parseDOM: [{ tag: "p" }, { tag: "div[data-block-type=paragraph]" }],
      toDOM: (node) => ["p", box(node, "paragraph"), 0],
    },
    heading: {
      group: "block", content: "inline*", attrs: { ...id, level: { default: 1 } }, defining: true,
      parseDOM: [1, 2, 3, 4, 5, 6].map((n) => ({ tag: `h${n}`, attrs: { level: Math.min(3, n) } })),
      toDOM: (node) => [`h${level(node.attrs.level)}`, box(node, "heading"), 0],
    },
    bullet: {
      group: "block", content: "inline*", attrs: { ...id, indent: { default: 0 } }, defining: true,
      parseDOM: [{ tag: "div[data-block-type=bullet]", getAttrs: (dom) => ({ indent: indentOf(dom) }) }],
      toDOM: (node) => ["div", box(node, "bullet", { "data-indent": String(node.attrs.indent) }), 0],
    },
    numbered: {
      group: "block", content: "inline*", attrs: { ...id, indent: { default: 0 } }, defining: true,
      parseDOM: [{ tag: "div[data-block-type=numbered]", getAttrs: (dom) => ({ indent: indentOf(dom) }) }],
      toDOM: (node) => ["div", box(node, "numbered", { "data-indent": String(node.attrs.indent) }), 0],
    },
    todo: {
      group: "block", content: "inline*", attrs: { ...id, indent: { default: 0 }, checked: { default: false } }, defining: true,
      parseDOM: [{ tag: "div[data-block-type=todo]", getAttrs: (dom) => ({ indent: indentOf(dom), checked: dom.dataset.checked === "true" }) }],
      toDOM: (node) => ["div", box(node, "todo", { "data-indent": String(node.attrs.indent), "data-checked": String(node.attrs.checked) }), 0],
    },
    quote: {
      group: "block", content: "inline*", attrs: id, defining: true,
      parseDOM: [{ tag: "blockquote" }],
      toDOM: (node) => ["blockquote", box(node, "quote"), 0],
    },
    code: {
      group: "block", content: "text*", marks: "", code: true, attrs: { ...id, language: { default: "" } }, defining: true,
      parseDOM: [{ tag: "pre", preserveWhitespace: "full", getAttrs: (dom) => ({ language: (dom.dataset.language ?? "").slice(0, DOCUMENT_LIMITS.language) }) }],
      toDOM: (node) => ["pre", { ...box(node, "code", { "data-language": node.attrs.language as string }), spellcheck: "false" }, ["code", 0]],
    },
    divider: {
      group: "block", attrs: id, selectable: true,
      parseDOM: [{ tag: "hr" }],
      toDOM: (node) => ["hr", box(node, "divider")],
    },
    table: {
      group: "block", content: "table_row+", attrs: id, tableRole: "table", isolating: true,
      parseDOM: [{ tag: "table" }],
      toDOM: (node) => ["div", { ...box(node, "table"), class: "doc-table" }, ["table", ["tbody", 0]]],
    },
    table_row: { content: "table_cell+", tableRole: "row", parseDOM: [{ tag: "tr" }], toDOM: () => ["tr", 0] },
    table_cell: {
      content: "inline*", tableRole: "cell", isolating: true,
      attrs: { colspan: { default: 1 }, rowspan: { default: 1 }, colwidth: { default: null } },
      parseDOM: [{ tag: "td" }, { tag: "th" }],
      toDOM: () => ["td", { dir: "auto" }, 0],
    },
    /** A picture. Its text is the caption. */
    image: {
      group: "block", content: "text*", marks: "", attrs: { ...id, attachment: { default: "" }, width: { default: null as number | null } }, defining: true, isolating: true, selectable: true,
      parseDOM: [{ tag: "figure[data-attachment]", contentElement: "figcaption", getAttrs: (dom) => ({ attachment: dom.dataset.attachment!, width: Number(dom.dataset.width) || null }) }],
      toDOM: (node) => ["figure", { ...box(node, "image"), "data-attachment": node.attrs.attachment as string, "data-width": String(node.attrs.width ?? "") },
        ["img", { src: pictureAddress(node.attrs.attachment as string), alt: node.textContent }], ["figcaption", 0]],
    },
    text: { group: "inline" },
    hard_break: { group: "inline", inline: true, selectable: false, linebreakReplacement: true, parseDOM: [{ tag: "br" }], toDOM: () => ["br"], leafText: () => "\n" },
    raw: {
      group: "inline", inline: true, atom: true, attrs: { source: {} },
      parseDOM: [{ tag: "span[data-raw]", getAttrs: (dom) => ({ source: dom.dataset.raw ?? "" }) }],
      toDOM: (node) => ["span", { "data-raw": node.attrs.source as string }, node.attrs.source as string],
      leafText: (node) => node.attrs.source as string,
    },
  },
  marks: {
    link: {
      attrs: { href: {} }, inclusive: false,
      parseDOM: [{ tag: "a[href]", getAttrs: (dom) => (SAFE_LINK.test(dom.getAttribute("href") ?? "") ? { href: dom.getAttribute("href") } : false) }],
      toDOM: (mark) => (SAFE_LINK.test(mark.attrs.href as string) ? ["a", { href: mark.attrs.href as string, target: "_blank", rel: "noreferrer noopener" }, 0] : ["span", { "data-link": "" }, 0]),
    },
    bold: {
      parseDOM: [{ tag: "strong" }, { tag: "b", getAttrs: (dom) => (/^(normal|400)$/.test(dom.style.fontWeight) ? false : null) }, { style: "font-weight", getAttrs: (value) => (/^(bold(er)?|[6-9]\d\d)$/.test(value) ? null : false) }],
      toDOM: () => ["strong", 0],
    },
    italic: { parseDOM: [{ tag: "em" }, { tag: "i" }, { style: "font-style=italic" }], toDOM: () => ["em", 0] },
    strike: { parseDOM: [{ tag: "s" }, { tag: "del" }, { tag: "strike" }, { style: "text-decoration=line-through" }], toDOM: () => ["s", 0] },
    mono: { code: true, parseDOM: [{ tag: "code" }, { tag: "kbd" }, { tag: "samp" }], toDOM: () => ["code", 0] },
  },
});

export const { nodes: N, marks: M } = documentSchema;
const MARK: Record<InlineMark, MarkType> = { bold: M.bold!, italic: M.italic!, strike: M.strike!, code: M.mono! };
export const isListNode = (node: Node) => node.type === N.bullet || node.type === N.numbered || node.type === N.todo;

/** Text that takes no formatting: code, and the caption of a picture. */
export const isPlain = (node: Node) => node.type === N.code || node.type === N.image;
/** A line of words, which can turn into another kind of line. */
export const isLine = (node: Node) => node.isTextblock && node.type !== N.image;

export function inlineNodes(text: string): Node[] {
  return parseInline(text).map((piece) => {
    if ("raw" in piece) return N.raw!.create({ source: piece.raw });
    const marks: Mark[] = piece.marks.map((mark) => MARK[mark].create());
    if (piece.href !== undefined) marks.push(M.link!.create({ href: piece.href }));
    const set = marks.reduce<readonly Mark[]>((all, mark) => mark.addToSet(all), []);
    return piece.text === "\n" ? N.hard_break!.create(null, null, set) : documentSchema.text(piece.text, set);
  });
}

export function inlineText(content: Fragment): string {
  const pieces: InlinePiece[] = [];
  content.forEach((node) => {
    if (node.type === N.raw) return void pieces.push({ raw: node.attrs.source as string });
    const marks = (Object.keys(MARK) as InlineMark[]).filter((mark) => MARK[mark].isInSet(node.marks));
    const link = M.link!.isInSet(node.marks);
    pieces.push({ text: node.type === N.hard_break ? "\n" : node.text ?? "", marks, ...(link ? { href: link.attrs.href as string } : {}) });
  });
  return writeInline(pieces);
}

const cell = (text: string) => N.table_cell!.create(null, inlineNodes(text));

export function blockNode(block: DocumentBlockContent, blockId: string | null): Node {
  const attrs: Attrs = { id: blockId };
  const content = () => inlineNodes(block.text ?? "");
  switch (block.type) {
    case "heading": return N.heading!.create({ ...attrs, level: block.level ?? 1 }, content());
    case "bullet": case "numbered": return N[block.type]!.create({ ...attrs, indent: block.indent ?? 0 }, content());
    case "todo": return N.todo!.create({ ...attrs, indent: block.indent ?? 0, checked: block.checked === true }, content());
    case "quote": return N.quote!.create(attrs, content());
    case "code": return N.code!.create({ ...attrs, language: block.language ?? "" }, block.text ? documentSchema.text(block.text.replace(/\r\n?/g, "\n")) : null);
    case "divider": return N.divider!.create(attrs);
    case "image": return N.image!.create({ ...attrs, attachment: block.attachment ?? "", width: block.width ?? null }, block.text ? documentSchema.text(block.text) : null);
    case "table": return N.table!.create(attrs, (block.rows?.length ? block.rows : [[""]]).map((row) => N.table_row!.create(null, (row.length ? row : [""]).map(cell))));
    default: return N.paragraph!.create(attrs, content());
  }
}

/** The whole content of a block, each field its type has written out, so a changed field is never left as it was. */
export function blockContent(node: Node): DocumentBlockContent {
  const text = () => inlineText(node.content);
  switch (node.type) {
    case N.heading: return { type: "heading", text: text(), level: level(node.attrs.level) };
    case N.bullet: return { type: "bullet", text: text(), indent: node.attrs.indent as number };
    case N.numbered: return { type: "numbered", text: text(), indent: node.attrs.indent as number };
    case N.todo: return { type: "todo", text: text(), indent: node.attrs.indent as number, checked: node.attrs.checked as boolean };
    case N.quote: return { type: "quote", text: text() };
    case N.code: return { type: "code", text: node.textContent, language: node.attrs.language as string };
    case N.divider: return { type: "divider" };
    // The server takes null as the picture's own size, and a missing width as no change.
    case N.image: return { type: "image", attachment: node.attrs.attachment as string, text: node.textContent.replace(/\s+/g, " ").trim(), width: node.attrs.width as number };
    case N.table: {
      const rows: string[][] = [];
      node.forEach((row) => { const cells: string[] = []; row.forEach((one) => cells.push(inlineText(one.content))); rows.push(cells); });
      return { type: "table", rows };
    }
    default: return { type: "paragraph", text: text() };
  }
}

/** Two blocks that say the same, whatever their ids. */
export function sameBlock(a: Node, b: Node): boolean {
  if (a === b) return true;
  return a.type === b.type && a.content.eq(b.content) && Object.keys(a.attrs).every((key) => key === "id" || a.attrs[key] === b.attrs[key]);
}

export const blockIds = (doc: Node): string[] => { const ids: string[] = []; doc.forEach((node) => ids.push(node.attrs.id as string)); return ids; };
export const blocksOf = (doc: Node): Node[] => { const list: Node[] = []; doc.forEach((node) => list.push(node)); return list; };
/** A page nobody has written on: one empty line. */
export const isBlank = (doc: Node): boolean => doc.childCount === 1 && doc.firstChild!.type === N.paragraph && doc.firstChild!.content.size === 0;

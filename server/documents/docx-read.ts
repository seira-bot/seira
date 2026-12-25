import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";

import { DOCUMENT_LIMITS as L, type DocumentBlockContent, type DocumentBlockType, type DocumentImportDropped } from "../../shared/document.ts";
import { ImportUploadError, openZipEntry, readZipEntries, type ZipEntryInfo } from "../ai-import/zip-reader.ts";
import { readOfficeXml, xmlChild, xmlChildren, XmlRefused, type XmlNode } from "../office-xml-read.ts";
import { inlineMarkdown, joinSpans, type TextSpan } from "./inline-markdown.ts";

/** The largest .docx taken, pictures included. */
export const DOCX_BYTES = 25_000_000;
const MAIN_PART_BYTES = 32_000_000;
const OTHER_PART_BYTES = 8_000_000;
const ENTRIES = 5_000;
const ELEMENTS = 600_000;
const DEPTH = 200;
const FIELD_DEPTH = 100;
const LINK_CHARS = 2_000;
const READ_MS = 5_000;

const REFUSALS = {
  docx_not_word: [400, "This file is not a Word document (.docx)."],
  docx_old_format: [400, "This is an older Word file. Open it in Word, save it as .docx and try again."],
  docx_password: [400, "This Word file has a password. Remove the password in Word and try again."],
  docx_busy: [503, "Other Word files are being read. Try again in a moment."],
  docx_macros: [400, "This Word file has macros. Save it in Word as .docx without macros and try again."],
  docx_damaged: [400, "This Word file is damaged and can't be read."],
  docx_too_big: [413, "This Word file is too large or too complex to open as a document."],
  document_too_big: [413, `This Word file is too long for one document. A document has at most ${L.blocks} blocks and ${L.bytes / 1_000_000} MB of text. Split the file and open each part.`],
} as const satisfies Record<string, readonly [number, string]>;
export type DocxRefusalCode = keyof typeof REFUSALS;

export class DocxRefused extends Error {
  readonly code: DocxRefusalCode;
  readonly status: number;
  constructor(code: DocxRefusalCode) {
    super(REFUSALS[code][1]);
    this.code = code;
    this.status = REFUSALS[code][0];
  }
}

export interface DocxContent {
  /** Empty when the file names none. */
  title: string;
  blocks: DocumentBlockContent[];
  dropped: DocumentImportDropped;
}

const nothingDropped = (): DocumentImportDropped => ({ pictures: 0, textBoxes: 0, objects: 0, equations: 0, notes: 0, comments: 0, deletedText: 0, hiddenText: 0, links: 0, tablesOfContents: 0, tableGrids: 0 });

const plainName = (name: string) => name.toLowerCase().replace(/[\s_-]+/g, "");
const QUOTE_STYLES = new Set(["quote", "intensequote", "blocktext", "blockquote", "quotations"]);
const CODE_STYLES = new Set(["code", "codeblock", "sourcecode", "htmlpreformatted", "preformattedtext", "preformatted"]);
const CODE_CHARACTER_STYLES = new Set(["codechar", "code", "inlinecode", "htmlcode", "htmlkeyboard", "htmlsample", "verbatimchar", "sourcetext"]);
const CONTENTS_STYLE = /^(?:toc|contents)(?:\d|heading)$/;
const NUMBERED_STYLE_DEPTH = /^list(?:bullet|number)([2-5])$/;
// Symbol fonts keep their glyphs in the private use area: these are Wingdings' ticks, crosses, boxes and arrow, and Symbol's bullet.
const SYMBOLS: Readonly<Record<number, string>> = { 0xf0fc: "✓", 0xf0fb: "✗", 0xf0a8: "☐", 0xf0fe: "☒", 0xf0e0: "→", 0xf0b7: "•" };
const BOX_BULLET = /^[☐□❏❑\uf0a8\uf071\uf06f]$/;
const TODO_MARK = /^\s*([☐☒☑])(?:[ \t\u00a0]|$)/;

const off = (value: string | undefined) => value === "0" || value === "false" || value === "off";
/** An on/off property: absent is undefined, and an element without a value is on. */
const toggle = (props: XmlNode | undefined, name: string): boolean | undefined => {
  const found = xmlChild(props, name);
  return found && !off(found.attrs["w:val"]);
};
const attr = (node: XmlNode | undefined, child: string, name = "w:val"): string | undefined => xmlChild(node, child)?.attrs[name];
const whole = (value: string | undefined): number | undefined => (value !== undefined && /^-?\d{1,9}$/.test(value) ? Number(value) : undefined);
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

interface ParagraphStyle { kind: "title" | "heading" | "quote" | "code" | "contents" | "plain"; level: 1 | 2 | 3; numId?: string; ilvl: number; /** How deep its list items show, for the built-in styles that say so in their name. */ indent: number; hidden: boolean }
interface CharacterStyle { bold: boolean; italic: boolean; strike: boolean; code: boolean; hidden: boolean }

const outlineLevel = (props: XmlNode | undefined): number | undefined => whole(attr(props, "w:outlineLvl"));
const headingLevel = (outline: number) => clamp(outline + 1, 1, 3) as 1 | 2 | 3;

class Styles {
  private readonly byId = new Map<string, XmlNode>();
  private readonly paragraphs = new Map<string, ParagraphStyle>();
  private readonly characters = new Map<string, CharacterStyle>();

  constructor(root: XmlNode | undefined) {
    for (const style of xmlChildren(root, "w:style")) if (style.attrs["w:styleId"]) this.byId.set(style.attrs["w:styleId"], style);
  }

  /** The style and the ones it is based on, nearest first. A style the file does not define is known by its id. */
  private chain(id: string): Array<{ name: string; node?: XmlNode }> {
    const chain: Array<{ name: string; node?: XmlNode }> = [];
    for (let at: string | undefined = id; at !== undefined && chain.length < 20;) {
      const node = this.byId.get(at);
      chain.push({ name: plainName(attr(node, "w:name") ?? at), ...(node ? { node } : {}) });
      at = attr(node, "w:basedOn");
    }
    return chain;
  }

  paragraph(id: string): ParagraphStyle {
    const known = this.paragraphs.get(id);
    if (known) return known;
    const chain = this.chain(id);
    const style: ParagraphStyle = { kind: "plain", level: 1, ilvl: 0, indent: 0, hidden: false };
    for (const { name, node } of chain) {
      const outline = outlineLevel(xmlChild(node, "w:pPr"));
      const heading = /^heading([1-9])$/.exec(name);
      if (CONTENTS_STYLE.test(name)) style.kind = "contents";
      else if (name === "title") style.kind = "title";
      else if (QUOTE_STYLES.has(name)) style.kind = "quote";
      else if (CODE_STYLES.has(name)) style.kind = "code";
      else if (heading || (outline !== undefined && outline >= 0 && outline < 9)) {
        style.kind = "heading";
        style.level = headingLevel(heading ? Number(heading[1]) - 1 : outline!);
      } else if (outline === undefined) continue;
      break;
    }
    const numbered = chain.find(({ node }) => attr(xmlChild(xmlChild(node, "w:pPr"), "w:numPr"), "w:numId") !== undefined);
    if (numbered) {
      const props = xmlChild(xmlChild(numbered.node, "w:pPr"), "w:numPr");
      style.numId = attr(props, "w:numId")!;
      style.ilvl = whole(attr(props, "w:ilvl")) ?? 0;
      style.indent = Math.max(style.ilvl, Number(NUMBERED_STYLE_DEPTH.exec(numbered.name)?.[1] ?? 1) - 1);
    }
    style.hidden = chain.map(({ node }) => toggle(xmlChild(node, "w:rPr"), "w:vanish")).find((value) => value !== undefined) ?? false;
    this.paragraphs.set(id, style);
    return style;
  }

  character(id: string): CharacterStyle {
    const known = this.characters.get(id);
    if (known) return known;
    const chain = this.chain(id);
    const nearest = (name: string) => chain.map(({ node }) => toggle(xmlChild(node, "w:rPr"), name)).find((value) => value !== undefined);
    const style: CharacterStyle = {
      bold: nearest("w:b") ?? chain[0]!.name === "strong", italic: nearest("w:i") ?? chain[0]!.name === "emphasis",
      strike: nearest("w:strike") ?? nearest("w:dstrike") ?? false, hidden: nearest("w:vanish") ?? false,
      code: chain.some(({ name }) => CODE_CHARACTER_STYLES.has(name)),
    };
    this.characters.set(id, style);
    return style;
  }
}

class Numbering {
  private readonly abstracts = new Map<string, XmlNode>();
  private readonly nums = new Map<string, XmlNode>();

  constructor(root: XmlNode | undefined) {
    for (const one of xmlChildren(root, "w:abstractNum")) this.abstracts.set(one.attrs["w:abstractNumId"] ?? "", one);
    for (const one of xmlChildren(root, "w:num")) this.nums.set(one.attrs["w:numId"] ?? "", one);
  }

  /** What a list level looks like, or null when it shows no mark. A list the file does not define is a bulleted one. */
  type(numId: string, ilvl: number, styles: Styles): "bullet" | "numbered" | "todo" | null {
    const level = String(ilvl);
    let num = this.nums.get(numId);
    let abstract = this.abstracts.get(attr(num, "w:abstractNumId") ?? "");
    const linked = attr(abstract, "w:numStyleLink");
    if (linked !== undefined) {
      num = this.nums.get(styles.paragraph(linked).numId ?? "") ?? num;
      abstract = this.abstracts.get(attr(num, "w:abstractNumId") ?? "");
    }
    const at = (parent: XmlNode | undefined, name: string) => parent?.children.find((one) => one.name === name && one.attrs["w:ilvl"] === level);
    const found = xmlChild(at(num, "w:lvlOverride"), "w:lvl") ?? at(abstract, "w:lvl");
    if (!found) return "bullet";
    const format = attr(found, "w:numFmt") ?? "decimal";
    const mark = attr(found, "w:lvlText") ?? "";
    if (format === "bullet") return BOX_BULLET.test(mark) ? "todo" : "bullet";
    return format === "none" || !mark ? null : "numbered";
  }
}

/** The address of a link a document may hold, written so that Markdown reads it back, or null. */
function linkTarget(raw: string): string | null {
  const url = raw.trim();
  if (url.length > LINK_CHARS || !/^(?:https?:\/\/|mailto:)/i.test(url) || !URL.canParse(url)) return null;
  // eslint-disable-next-line no-control-regex
  let safe = url.replace(/[\u0000-\u0020\u007f-\u00a0<>\\]/g, (char) => encodeURIComponent(char)).replace(/&(?=#?\w+;)/g, "\\&");
  let depth = 0;
  for (const char of safe) {
    if (char === "(") depth++;
    if (char === ")" && --depth < 0) break;
  }
  if (depth !== 0) safe = safe.replace(/\(/g, "%28").replace(/\)/g, "%29");
  return safe;
}

const FIELD_LINK = /^\s*HYPERLINK\s+"([^"]{1,2000})"/i;

/** Newlines inside an element's text are only how the file is laid out. */
function oneLine(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "\n" || text[end - 1] === "\r")) end--;
  return text.slice(0, end).replace(/[\r\n]+/g, " ");
}

/** A table that a document's table can't hold as a grid. */
class NotAGrid extends Error {}

interface Field { result: boolean; instruction: string; link: string | null }
interface Context { link?: string; styleHidden: boolean }
interface List { type: "bullet" | "numbered" | "todo"; indent: number; checked?: boolean }
interface Paragraph { spans: TextSpan[]; style: ParagraphStyle; list: List | null; divider: boolean; props: XmlNode | undefined }

class Body {
  title = "";
  readonly blocks: DocumentBlockContent[] = [];
  dropped = nothingDropped();
  private readonly styles: Styles;
  private readonly numbering: Numbering;
  private readonly links: ReadonlyMap<string, string>;
  private readonly tick: () => void;
  private readonly targets = new Map<string, string | null>();
  private fields: Field[] = [];
  private chars = 0;
  private started = false;
  private inContents = false;
  private rule = false;
  /** The last block is a code paragraph that the next one goes on with. */
  private openCode = false;

  constructor(parts: { styles: Styles; numbering: Numbering; links: ReadonlyMap<string, string>; tick(): void }) {
    this.styles = parts.styles;
    this.numbering = parts.numbering;
    this.links = parts.links;
    this.tick = parts.tick;
  }

  private push(block: DocumentBlockContent): void {
    this.started = true;
    this.openCode = false;
    this.count((block.text?.length ?? 0) + (block.rows?.reduce((sum, row) => sum + row.reduce((all, cell) => all + cell.length, 0), 0) ?? 0));
    if (this.blocks.length >= L.blocks) throw new DocxRefused("document_too_big");
    this.blocks.push(block);
  }

  private count(chars: number): void {
    this.chars += chars;
    if (this.chars > L.bytes) throw new DocxRefused("document_too_big");
  }

  container(node: XmlNode): void {
    for (const child of node.children) {
      switch (child.name) {
        case "w:p": this.paragraph(child); break;
        case "w:tbl": this.table(child); break;
        case "w:altChunk": this.dropped.objects++; break;
        case "w:del": case "w:moveFrom": this.dropped.deletedText++; break;
        default: {
          const inner = this.wrapped(child);
          if (inner) this.container(inner);
        }
      }
    }
  }

  /** What an element that only wraps others holds; undefined for any other element. */
  private wrapped(node: XmlNode): XmlNode | undefined {
    switch (node.name) {
      case "w:ins": case "w:moveTo": case "w:customXml": case "w:smartTag": case "w:bdo": case "w:dir": return node;
      case "w:sdt": return xmlChild(node, "w:sdtContent");
      case "mc:AlternateContent": return xmlChild(node, "mc:Choice") ?? xmlChild(node, "mc:Fallback");
      default: return undefined;
    }
  }

  private read(node: XmlNode): Paragraph {
    this.tick();
    const props = xmlChild(node, "w:pPr");
    const base = this.styles.paragraph(attr(props, "w:pStyle") ?? "");
    const outline = outlineLevel(props);
    const style: ParagraphStyle = base.kind === "plain" && outline !== undefined && outline >= 0 && outline < 9 ? { ...base, kind: "heading", level: headingLevel(outline) } : base;
    const spans: TextSpan[] = [];
    this.rule = false;
    this.inline(node, { styleHidden: base.hidden }, spans);
    // A field's code never shows, so one that does not end in its paragraph can't hide the rest of the file.
    const code = this.fields.findIndex((field) => !field.result);
    if (code >= 0) this.fields.length = code;
    const text = joinSpans(spans);
    const border = xmlChild(props, "w:pBdr");
    const line = (side: string) => { const value = attr(border, side); return value !== undefined && value !== "nil" && value !== "none"; };
    return { spans: text, style, props, list: this.list(props, style, text), divider: this.rule || line("w:bottom") || line("w:top") };
  }

  private list(props: XmlNode | undefined, style: ParagraphStyle, spans: TextSpan[]): List | null {
    if (style.kind !== "plain") return null;
    const own = xmlChild(props, "w:numPr");
    const numId = attr(own, "w:numId") ?? style.numId;
    const ownLevel = whole(attr(own, "w:ilvl"));
    const ilvl = clamp(ownLevel ?? style.ilvl, 0, 8), depth = clamp(ownLevel ?? style.indent, 0, 4);
    const type = numId === undefined || numId === "0" ? null : this.numbering.type(numId, ilvl, this.styles);
    const mark = TODO_MARK.exec(spans[0]?.text ?? "");
    if (!mark) return type && { type, indent: depth };
    spans[0] = { ...spans[0]!, text: spans[0]!.text.slice(mark[0].length) };
    if (type) return { type: "todo", indent: depth, checked: mark[1] !== "☐" };
    const indent = xmlChild(props, "w:ind");
    const left = whole(indent?.attrs["w:left"] ?? indent?.attrs["w:start"]) ?? 0;
    // The download steps a to-do in by 360 twips for each level, the first included, with no hanging indent.
    const level = indent?.attrs["w:hanging"] === undefined && left % 360 === 0 ? left / 360 - 1 : 0;
    return { type: "todo", indent: clamp(level, 0, 4), checked: mark[1] !== "☐" };
  }

  private paragraph(node: XmlNode): void {
    const { spans, style, list, divider, props } = this.read(node);
    const wasContents = this.inContents;
    this.inContents = style.kind === "contents";
    if (this.inContents) {
      if (!wasContents) this.dropped.tablesOfContents++;
      return;
    }
    if (style.kind === "code") return this.code(spans.map((span) => span.text).join(""), xmlChild(props, "w:keepLines") !== undefined);
    const empty = spans.every((span) => !span.text.trim());
    if (empty) {
      this.openCode = false;
      if (list?.checked !== undefined) this.push({ type: "todo", text: "", checked: list.checked, ...(list.indent ? { indent: list.indent } : {}) });
      else if (divider) this.push({ type: "divider" });
      return;
    }
    if (style.kind === "title" && !this.started) {
      const title = spans.map((span) => span.text).join("").replace(/\s+/g, " ").trim();
      this.started = true;
      this.title = title;
      if (title.length <= L.title) return;
    }
    if (style.kind === "title" || style.kind === "heading") {
      const allBold = spans.every((span) => span.bold || !span.text.trim());
      return this.text("heading", allBold ? spans.map((span) => ({ ...span, bold: false })) : spans, { level: style.kind === "title" ? 1 : style.level });
    }
    if (list) return this.text(list.type, spans, { ...(list.indent ? { indent: list.indent } : {}), ...(list.type === "todo" ? { checked: list.checked === true } : {}) });
    this.text(style.kind === "quote" ? "quote" : "paragraph", spans, {});
  }

  private text(type: DocumentBlockType, spans: readonly TextSpan[], extra: Partial<DocumentBlockContent>): void {
    for (const text of pieces(spans)) if (text) this.push({ type, text, ...extra });
  }

  /** Word files hold code one line to a paragraph; `whole` marks a paragraph that is a block by itself. */
  private code(text: string, isWhole: boolean): void {
    const last = this.blocks.at(-1);
    if (!isWhole && this.openCode && last && last.text!.length + 1 + text.length <= L.text) {
      this.count(text.length + 1);
      last.text += `\n${text}`;
      return;
    }
    if (!text.trim()) return;
    for (let rest = text; rest;) {
      const cut = rest.length <= L.text ? rest.length : cutAt(rest, L.text, /\n/);
      this.push({ type: "code", text: rest.slice(0, cut) });
      rest = rest.slice(cut).replace(/^\n/, "");
    }
    this.openCode = !isWhole;
  }

  private inline(node: XmlNode, context: Context, out: TextSpan[]): void {
    for (const child of node.children) {
      switch (child.name) {
        case "w:r": this.run(child, context, out); break;
        case "w:hyperlink": {
          const id = child.attrs["r:id"];
          const target = id === undefined ? undefined : this.links.get(id);
          this.linked(target === undefined ? undefined : this.target(target + (child.attrs["w:anchor"] ? `#${child.attrs["w:anchor"]}` : "")), id !== undefined, child, context, out);
          break;
        }
        case "w:fldSimple": {
          const target = FIELD_LINK.exec(child.attrs["w:instr"] ?? "")?.[1];
          this.linked(target === undefined ? undefined : this.target(target), target !== undefined, child, context, out);
          break;
        }
        case "w:del": case "w:moveFrom": this.dropped.deletedText++; break;
        case "m:oMath": case "m:oMathPara": this.dropped.equations++; break;
        default: {
          const inner = this.wrapped(child);
          if (inner) this.inline(inner, context, out);
        }
      }
    }
  }

  private target(raw: string): string | null {
    let target = this.targets.get(raw);
    if (target === undefined) this.targets.set(raw, target = linkTarget(raw));
    return target;
  }

  private linked(link: string | null | undefined, wanted: boolean, node: XmlNode, context: Context, out: TextSpan[]): void {
    if (wanted && !link) this.dropped.links++;
    this.inline(node, link ? { ...context, link } : context, out);
  }

  private run(node: XmlNode, context: Context, out: TextSpan[]): void {
    const props = xmlChild(node, "w:rPr");
    const styleId = attr(props, "w:rStyle");
    const style = styleId === undefined ? undefined : this.styles.character(styleId);
    const hidden = toggle(props, "w:vanish") ?? (style?.hidden || context.styleHidden);
    const code = style?.code ?? false;
    const format: Omit<TextSpan, "text"> = {
      bold: toggle(props, "w:b") ?? style?.bold ?? false,
      italic: toggle(props, "w:i") ?? style?.italic ?? false,
      strike: toggle(props, "w:strike") ?? toggle(props, "w:dstrike") ?? style?.strike ?? false,
      ...(code ? { code } : {}),
    };
    this.runContent(node, format, hidden, context, out);
  }

  private runContent(node: XmlNode, format: Omit<TextSpan, "text">, hidden: boolean, context: Context, out: TextSpan[]): void {
    let hid = false;
    const write = (text: string) => {
      if (!text || this.fields.some((field) => !field.result)) return;
      if (hidden) { hid = true; return; }
      const link = this.fields.at(-1)?.link ?? context.link;
      out.push({ ...format, text, ...(link ? { link } : {}) });
    };
    for (const child of node.children) {
      switch (child.name) {
        case "w:t": write(oneLine(child.text)); break;
        case "w:tab": case "w:ptab": write("\t"); break;
        case "w:br": if ((child.attrs["w:type"] ?? "textWrapping") === "textWrapping") write("\n"); break;
        case "w:cr": write("\n"); break;
        case "w:noBreakHyphen": write("\u2011"); break;
        case "w:sym": {
          const char = Number.parseInt(child.attrs["w:char"] ?? "", 16);
          if (char >= 0x20 && char <= 0xffff) write(SYMBOLS[char] ?? (char >= 0xd800 && char <= 0xf8ff ? "\ufffd" : String.fromCharCode(char)));
          break;
        }
        case "w:ruby": this.inline(xmlChild(child, "w:rubyBase") ?? child, context, out); break;
        case "w:fldChar": this.field(child.attrs["w:fldCharType"]); break;
        case "w:instrText": {
          const field = this.fields.at(-1);
          if (field && !field.result && field.instruction.length < LINK_CHARS * 2) field.instruction += child.text;
          break;
        }
        case "w:delText": this.dropped.deletedText++; break;
        case "w:footnoteReference": case "w:endnoteReference": this.dropped.notes++; break;
        case "w:commentReference": this.dropped.comments++; break;
        case "w:drawing": case "w:pict": case "w:object": this.drawing(child); break;
        case "mc:AlternateContent": {
          const inner = this.wrapped(child);
          if (inner) this.runContent(inner, format, hidden, context, out);
          break;
        }
        default: break;
      }
    }
    if (hid) this.dropped.hiddenText++;
  }

  private field(type: string | undefined): void {
    const field = this.fields.at(-1);
    if (type === "begin") {
      if (this.fields.length >= FIELD_DEPTH) throw new DocxRefused("docx_damaged");
      this.fields.push({ result: false, instruction: "", link: field?.link ?? null });
    } else if (type === "separate" && field && !field.result) {
      field.result = true;
      const target = FIELD_LINK.exec(field.instruction)?.[1];
      if (target === undefined) return;
      const link = this.target(target);
      if (link) field.link = link;
      else this.dropped.links++;
    } else if (type === "end") this.fields.pop();
  }

  private drawing(node: XmlNode): void {
    if (node.name === "w:object") return void this.dropped.objects++;
    const visit = (at: XmlNode) => {
      switch (at.name) {
        case "pic:pic": case "v:imagedata": this.dropped.pictures++; return;
        case "c:chart": case "dgm:relIds": this.dropped.objects++; return;
        case "w:txbxContent": this.dropped.textBoxes++; return;
        case "mc:AlternateContent": { const inner = this.wrapped(at); if (inner) visit(inner); return; }
        default:
          if (at.attrs["o:hr"] === "t") this.rule = true;
          for (const child of at.children) visit(child);
      }
    };
    visit(node);
  }

  private *rows(table: XmlNode, name: "w:tr" | "w:tc"): Generator<XmlNode> {
    for (const child of table.children) {
      if (child.name === name) {
        if (xmlChild(xmlChild(child, "w:trPr"), "w:del")) this.dropped.deletedText++;
        else yield child;
        continue;
      }
      const inner = this.wrapped(child);
      if (inner) yield* this.rows(inner, name);
    }
  }

  /** The table as rows of cell texts. A merged cell's text is in its first cell. Throws NotAGrid when it has more columns
   * than a document's table, or a cell with more text. */
  private grid(table: XmlNode): string[][] {
    const rows: string[][] = [];
    let chars = 0;
    for (const row of this.rows(table, "w:tr")) {
      const cells: string[] = Array<string>(clamp(whole(attr(xmlChild(row, "w:trPr"), "w:gridBefore")) ?? 0, 0, L.tableColumns + 1)).fill("");
      for (const cell of this.rows(row, "w:tc")) {
        const props = xmlChild(cell, "w:tcPr");
        const merge = xmlChild(props, "w:vMerge");
        const text = merge && merge.attrs["w:val"] !== "restart" ? "" : this.cell(cell, rows.length === 0, { left: L.cell }).join("\n");
        const span = clamp(whole(attr(props, "w:gridSpan")) ?? 1, 1, L.tableColumns + 1);
        cells.push(text, ...Array<string>(span - 1).fill(""));
        if (cells.length > L.tableColumns || text.length > L.cell) throw new NotAGrid();
        chars += text.length;
        if (chars > L.bytes) throw new DocxRefused("document_too_big");
      }
      rows.push(cells);
    }
    return rows;
  }

  /** `room` counts down the characters the cell may still take, so a huge one is given up before it is written out. */
  private cell(node: XmlNode, header: boolean, room: { left: number }): string[] {
    const lines: string[] = [];
    for (const child of node.children) {
      if (child.name === "w:p") {
        const { spans, list, style } = this.read(child);
        for (const span of spans) room.left -= span.text.length + (span.link?.length ?? 0);
        if (room.left < 0) throw new NotAGrid();
        // A header shows in bold already.
        const text = inlineMarkdown(header ? spans.map((span) => ({ ...span, bold: false })) : spans);
        const mark = list?.type === "todo" ? (list.checked ? "☒ " : "☐ ") : list ? "• " : "";
        if (text && style.kind !== "contents") lines.push(mark + text);
      } else if (child.name === "w:tbl") {
        for (const row of this.rows(child, "w:tr")) {
          const text = [...this.rows(row, "w:tc")].map((cell) => this.cell(cell, header, room).join(" ")).filter(Boolean).join(" | ");
          if (text) lines.push(text);
        }
      } else {
        const inner = this.wrapped(child);
        if (inner) lines.push(...this.cell(inner, header, room));
      }
    }
    return lines;
  }

  private table(node: XmlNode): void {
    this.inContents = false;
    const before = { dropped: { ...this.dropped }, fields: this.fields.map((field) => ({ ...field })) };
    let rows: string[][];
    try {
      rows = this.grid(node);
    } catch (error) {
      if (!(error instanceof NotAGrid)) throw error;
      this.dropped = before.dropped;
      this.fields = before.fields;
      this.dropped.tableGrids++;
      for (const row of this.rows(node, "w:tr")) for (const cell of this.rows(row, "w:tc")) this.container(cell);
      return;
    }
    const width = Math.max(0, ...rows.map((row) => row.length));
    if (!width) return;
    const [header, ...body] = rows.map((row) => [...row, ...Array<string>(width - row.length).fill("")]);
    for (let at = 0; at === 0 || at < body.length; at += L.tableRows - 1) this.push({ type: "table", rows: [header!, ...body.slice(at, at + L.tableRows - 1)] });
  }
}

/** Where to cut a text so the first part has at most `most` characters: after the last match of `between`, else anywhere
 * but inside a character. */
function cutAt(text: string, most: number, between: RegExp): number {
  for (let at = most; at > most / 2; at--) if (between.test(text[at]!)) return at;
  const code = text.charCodeAt(most);
  return code >= 0xdc00 && code <= 0xdfff ? most - 1 : most;
}

/** The text as Markdown, in as many parts as the length limit of a block needs. */
function* pieces(spans: readonly TextSpan[], most: number = L.text): Generator<string> {
  const parts: TextSpan[][] = [[]];
  let room = most;
  for (const span of spans) {
    let rest = span.text;
    // A link's address is written out with its text.
    const address = span.link?.length ?? 0;
    if (address >= room) {
      parts.push([]);
      room = most;
    }
    room = Math.max(1, room - address);
    while (rest.length > room) {
      const cut = cutAt(rest, room, /\s/);
      parts.at(-1)!.push({ ...span, text: rest.slice(0, cut) });
      parts.push([]);
      rest = rest.slice(cut);
      room = Math.max(1, most - address);
    }
    if (rest) parts.at(-1)!.push({ ...span, text: rest });
    room -= rest.length;
  }
  for (const part of parts) {
    const text = inlineMarkdown(part);
    if (text.length <= L.text) yield text;
    else yield* pieces(part, Math.floor(most / 2));
  }
}

function folderPath(part: string, target: string): string {
  return target.startsWith("/") ? target.slice(1) : posix.normalize(posix.join(posix.dirname(part), target));
}

/** Reads parts of a .docx. Only the parts asked for are unpacked, each up to its own limit. */
class Package {
  private readonly archive: string;
  private readonly entries: ReadonlyMap<string, ZipEntryInfo>;
  private readonly until = performance.now() + READ_MS;

  constructor(archive: string, entries: readonly ZipEntryInfo[]) {
    this.archive = archive;
    this.entries = new Map(entries.map((entry) => [entry.name.toLowerCase(), entry]));
  }

  readonly tick = (): void => { if (performance.now() > this.until) throw new DocxRefused("docx_too_big"); };

  async xml(name: string | undefined, most = OTHER_PART_BYTES): Promise<XmlNode | undefined> {
    const entry = name === undefined ? undefined : this.entries.get(name.toLowerCase());
    if (!entry) return undefined;
    if (entry.size > most) throw new DocxRefused("docx_too_big");
    const chunks: Buffer[] = [];
    for await (const chunk of await openZipEntry(this.archive, entry)) chunks.push(chunk as Buffer);
    this.tick();
    return readOfficeXml(Buffer.concat(chunks), { elements: ELEMENTS, depth: DEPTH, tick: this.tick });
  }

  /** What a part points to: other parts of the file by the kind of relation, and addresses outside it by id. */
  async relations(part: string): Promise<{ part(kind: string): string | undefined; links: Map<string, string> }> {
    const root = await this.xml(posix.join(posix.dirname(part), "_rels", `${posix.basename(part)}.rels`));
    const parts = new Map<string, string>(), links = new Map<string, string>();
    for (const one of xmlChildren(root, "rel:Relationship")) {
      const kind = one.attrs.Type?.slice(one.attrs.Type.lastIndexOf("/") + 1) ?? "";
      const target = one.attrs.Target ?? "";
      if (one.attrs.TargetMode !== "External") parts.set(kind, folderPath(part, target));
      else if (kind === "hyperlink" && one.attrs.Id) links.set(one.attrs.Id, target);
    }
    return { part: (kind) => parts.get(kind), links };
  }
}

/** The parts of the .docx at this path, as the content of a document. */
export async function readPackage(archive: string): Promise<DocxContent> {
  const entries = await readZipEntries(archive, ENTRIES);
  if (entries.some((entry) => /(?:^|\/)vbaProject\.bin$/i.test(entry.name))) throw new DocxRefused("docx_macros");
  const file = new Package(archive, entries);
  const types = await file.xml("[Content_Types].xml");
  if (types?.children.some((one) => /macroEnabled/i.test(one.attrs.ContentType ?? ""))) throw new DocxRefused("docx_macros");

  const top = await file.relations("");
  const main = top.part("officeDocument") ?? "word/document.xml";
  const document = await file.xml(main, MAIN_PART_BYTES);
  const content = document?.name === "w:document" ? xmlChild(document, "w:body") : undefined;
  if (!content) throw new DocxRefused("docx_not_word");

  const relations = await file.relations(main);
  const styles = new Styles(await file.xml(relations.part("styles")));
  const numbering = new Numbering(await file.xml(relations.part("numbering")));
  const core = await file.xml(top.part("core-properties") ?? "docProps/core.xml");
  const body = new Body({ styles, numbering, links: relations.links, tick: file.tick });
  body.container(content);
  const title = body.title || (xmlChild(core, "dc:title")?.text ?? "").replace(/\s+/g, " ").trim();
  return { title, blocks: body.blocks, dropped: body.dropped };
}

const ZIP = Buffer.from("PK\u0003\u0004", "latin1");
// Word keeps .doc files, and .docx files with a password, in an OLE compound file.
const OLE = Buffer.from("d0cf11e0a1b11ae1", "hex");

/** Why the file could not be read, or null when the fault is not in the file. */
export function docxRefusal(error: unknown): DocxRefused | null {
  if (error instanceof DocxRefused) return error;
  if (error instanceof ImportUploadError) return new DocxRefused(error.code === "too-many-files" ? "docx_too_big" : "docx_damaged");
  if (error instanceof XmlRefused) return new DocxRefused(error.reason === "too-big" ? "docx_too_big" : "docx_damaged");
  return String((error as { code?: unknown } | null)?.code).startsWith("Z_") ? new DocxRefused("docx_damaged") : null;
}

/** A Word file as the content of a document: its title, its blocks and what a document can't hold. Security: the file is
 * hostile until read. Only the XML parts named here are unpacked, nothing it points to is opened, and every size, count,
 * depth and the time are bounded. Throws DocxRefused. */
export async function readDocx(bytes: Uint8Array, read: (archive: string) => Promise<DocxContent> = readPackage): Promise<DocxContent> {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (file.length > DOCX_BYTES) throw new DocxRefused("docx_too_big");
  if (file.subarray(0, OLE.length).equals(OLE)) throw new DocxRefused(file.includes("EncryptedPackage", 0, "utf16le") ? "docx_password" : "docx_old_format");
  if (!file.subarray(0, ZIP.length).equals(ZIP)) throw new DocxRefused("docx_not_word");
  const scratch = await mkdtemp(join(tmpdir(), "seira-docx-"));
  try {
    const archive = join(scratch, "file.docx");
    await writeFile(archive, file, { mode: 0o600 });
    return await read(archive);
  } catch (error) {
    throw docxRefusal(error) ?? error;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

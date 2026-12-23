import { fromMarkdown } from "mdast-util-from-markdown";

import type { DocumentBlockContent, DocumentState } from "../../shared/document.ts";
import { xml } from "../office-xml.ts";
import { zipFiles } from "../zip-write.ts";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PAGE_TWIPS = 9_000;
const LINK = /^(?:https?:|mailto:)/i;
/** Characters of document.xml one download may hold. A full document is 1 MB of JSON; Markdown marks can grow it tens of times. */
export const DOCX_TEXT_LIMIT = 20_000_000;

export class DocxTooBig extends Error {
  constructor() { super("This document is too big to download as a Word file. Download it as Markdown instead."); }
}

interface Marks { bold?: boolean; italic?: boolean; strike?: boolean; code?: boolean; link?: boolean }
interface Node { type: string; value?: string; url?: string; children?: Node[] }

// The Markdown parser slows down on text dense with marks or line breaks, so a text with more of them than this,
// or any text once parsing has taken PARSE_MS, is written as it is.
const BLOCK_MARKS = 1_000;
const PARSE_MS = 1_000;
const MARK = /[*_~`[\]<>!\\&\n]/g;

// The block's type says what it is, so only inline Markdown is read: "1986. A year" stays a sentence, not a list.
const INLINE_ONLY = { extensions: [{ disable: { null: ["list", "blockQuote", "codeFenced", "codeIndented", "definition", "headingAtx", "htmlFlow", "setextUnderline", "thematicBreak"] } }] };

class Links {
  readonly list: string[] = [];
  readonly parseUntil = performance.now() + PARSE_MS;
  id(url: string): string {
    const at = this.list.indexOf(url);
    if (at >= 0) return `rIdL${at + 1}`;
    this.list.push(url);
    return `rIdL${this.list.length}`;
  }
}

function run(text: string, marks: Marks): string {
  if (!text) return "";
  const props = [
    marks.link ? `<w:rStyle w:val="Hyperlink"/>` : marks.code ? `<w:rStyle w:val="CodeChar"/>` : "",
    marks.bold ? "<w:b/>" : "", marks.italic ? "<w:i/>" : "", marks.strike ? "<w:strike/>" : "",
  ].join("");
  const body = text.split("\n").map((line) => `<w:t xml:space="preserve">${xml(line)}</w:t>`).join("<w:br/>");
  return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ""}${body}</w:r>`;
}

const PHRASING = new Set(["text", "strong", "emphasis", "delete", "inlineCode", "link", "break", "html", "image", "linkReference", "imageReference"]);

function runs(nodes: readonly Node[], marks: Marks, links: Links): string {
  let out = "";
  nodes.forEach((node, index) => {
    if (index > 0 && !PHRASING.has(node.type) && !PHRASING.has(nodes[index - 1]!.type)) out += "<w:r><w:br/></w:r>";
    switch (node.type) {
      case "text": case "html": out += run(node.value ?? "", marks); break;
      case "image": out += run((node as Node & { alt?: string }).alt ?? "", marks); break;
      case "inlineCode": out += run(node.value ?? "", { ...marks, code: true }); break;
      case "break": out += "<w:r><w:br/></w:r>"; break;
      case "strong": out += runs(node.children ?? [], { ...marks, bold: true }, links); break;
      case "emphasis": out += runs(node.children ?? [], { ...marks, italic: true }, links); break;
      case "delete": out += runs(node.children ?? [], { ...marks, strike: true }, links); break;
      case "link": {
        const external = node.url !== undefined && LINK.test(node.url);
        const inner = runs(node.children ?? [], external ? { ...marks, link: true } : marks, links);
        out += external ? `<w:hyperlink r:id="${links.id(node.url!)}">${inner}</w:hyperlink>` : inner;
        break;
      }
      default:
        if (node.children) out += runs(node.children, marks, links);
        else if (node.value) out += run(node.value, marks);
    }
  });
  return out;
}

/** A block's inline Markdown as Word runs. */
function inline(text: string, links: Links, marks: Marks = {}): string {
  if (!text) return "";
  const count = text.match(MARK)?.length ?? 0;
  if (count > BLOCK_MARKS || performance.now() > links.parseUntil) return run(text, marks);
  return runs((fromMarkdown(text, INLINE_ONLY) as Node).children ?? [], marks, links);
}

const paragraph = (props: string, body: string) => `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ""}${body}</w:p>`;

function table(rows: readonly string[][], links: Links): string {
  const columns = Math.max(1, ...rows.map((row) => row.length));
  const width = Math.floor(PAGE_TWIPS / columns);
  const grid = `<w:tblGrid>${`<w:gridCol w:w="${width}"/>`.repeat(columns)}</w:tblGrid>`;
  const body = rows.map((row, r) => {
    const cells = Array.from({ length: columns }, (_, c) =>
      `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/></w:tcPr>${paragraph("", inline(row[c] ?? "", links, r === 0 ? { bold: true } : {}))}</w:tc>`).join("");
    return `<w:tr>${r === 0 ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}${cells}</w:tr>`;
  }).join("");
  return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="${width * columns}" w:type="dxa"/></w:tblPr>${grid}${body}</w:tbl>`;
}

const listLevel = (block: DocumentBlockContent) => Math.max(0, Math.min(4, block.indent ?? 0));

function body(doc: Pick<DocumentState, "title" | "blocks">, links: Links): { xml: string; lists: number } {
  const parts: string[] = [paragraph(`<w:pStyle w:val="Title"/>`, run(doc.title, {}))];
  let lists = 0;
  let previous: string | null = null;
  let total = 0;
  for (const block of doc.blocks) {
    const before = parts.length;
    const text = block.text ?? "";
    switch (block.type) {
      case "heading": parts.push(paragraph(`<w:pStyle w:val="Heading${block.level ?? 1}"/>`, inline(text, links))); break;
      case "bullet": parts.push(paragraph(`<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="${listLevel(block)}"/><w:numId w:val="1"/></w:numPr>`, inline(text, links))); break;
      case "numbered":
        if (previous !== "numbered") lists++;
        parts.push(paragraph(`<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="${listLevel(block)}"/><w:numId w:val="${lists + 1}"/></w:numPr>`, inline(text, links)));
        break;
      case "todo":
        parts.push(paragraph(`<w:pStyle w:val="ListParagraph"/><w:ind w:left="${360 * (listLevel(block) + 1)}"/>`, run(block.checked ? "☒ " : "☐ ", {}) + inline(text, links)));
        break;
      case "quote": parts.push(paragraph(`<w:pStyle w:val="Quote"/>`, inline(text, links))); break;
      case "code": parts.push(paragraph(`<w:pStyle w:val="Code"/>`, run(text, {}))); break;
      case "divider": parts.push(paragraph(`<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="auto"/></w:pBdr>`, "")); break;
      case "table": if (block.rows?.length) parts.push(table(block.rows, links)); break;
      default: parts.push(paragraph("", inline(text, links)));
    }
    previous = block.type;
    for (let i = before; i < parts.length; i++) total += parts[i]!.length;
    if (total > DOCX_TEXT_LIMIT) throw new DocxTooBig();
  }
  parts.push("<w:p/>");
  return { xml: parts.join(""), lists };
}

const LEVELS = [0, 1, 2, 3, 4];
const BULLETS = ["•", "◦", "▪", "•", "◦"];

function numbering(lists: number): string {
  const level = (ilvl: number, format: string, text: string) =>
    `<w:lvl w:ilvl="${ilvl}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${360 * (ilvl + 1) + 360}" w:hanging="360"/></w:pPr></w:lvl>`;
  const bullet = `<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${LEVELS.map((i) => level(i, "bullet", BULLETS[i]!)).join("")}</w:abstractNum>`;
  const decimal = `<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${LEVELS.map((i) => level(i, i % 2 ? "lowerLetter" : "decimal", `%${i + 1}.`)).join("")}</w:abstractNum>`;
  const restart = LEVELS.map((i) => `<w:lvlOverride w:ilvl="${i}"><w:startOverride w:val="1"/></w:lvlOverride>`).join("");
  const nums = Array.from({ length: lists }, (_, n) => `<w:num w:numId="${n + 2}"><w:abstractNumId w:val="1"/>${restart}</w:num>`).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="${W}">${bullet}${decimal}<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>${nums}</w:numbering>`;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="${W}">`
  + `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault>`
  + `<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>`
  + `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>`
  + `<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:b/><w:sz w:val="48"/><w:szCs w:val="48"/></w:rPr></w:style>`
  + [1, 2, 3].map((level) => `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="${level === 1 ? 360 : 240}" w:after="120"/><w:outlineLvl w:val="${level - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${[36, 30, 26][level - 1]}"/><w:szCs w:val="${[36, 30, 26][level - 1]}"/></w:rPr></w:style>`).join("")
  + `<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="60"/><w:contextualSpacing/></w:pPr></w:style>`
  + `<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="BFBFBF"/></w:pBdr><w:ind w:left="360"/></w:pPr><w:rPr><w:i/><w:color w:val="595959"/></w:rPr></w:style>`
  + `<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/><w:spacing w:after="120" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr></w:style>`
  + `<w:style w:type="character" w:styleId="CodeChar"><w:name w:val="Code Char"/><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/></w:rPr></w:style>`
  + `<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>`
  + `<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`).join("")}</w:tblBorders><w:tblCellMar><w:left w:w="108" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>`
  + `</w:styles>`;

/** The document as a Word .docx: its title, headings, lists, to-dos, quotes, code, dividers, tables and inline Markdown
 * (bold, italic, code, links to web and mail addresses). Images, fields and links to files are never written.
 * Throws DocxTooBig. */
export function documentDocx(doc: Pick<DocumentState, "title" | "blocks">): Buffer {
  const links = new Links();
  const content = body(doc, links);
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${content.xml}`
    + `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const documentRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + `<Relationship Id="rIdStyles" Type="${R}/styles" Target="styles.xml"/><Relationship Id="rIdNumbering" Type="${R}/numbering" Target="numbering.xml"/>`
    + links.list.map((url, i) => `<Relationship Id="rIdL${i + 1}" Type="${R}/hyperlink" Target="${xml(url)}" TargetMode="External"/>`).join("")
    + `</Relationships>`;
  const types = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
    + `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>`
    + `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>`
    + `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>`
    + `<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>`
    + `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + `<Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/>`
    + `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`;
  const core = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${xml(doc.title)}</dc:title></cp:coreProperties>`;
  return zipFiles([
    { name: "[Content_Types].xml", data: types },
    { name: "_rels/.rels", data: rels },
    { name: "docProps/core.xml", data: core },
    { name: "word/document.xml", data: document },
    { name: "word/_rels/document.xml.rels", data: documentRels },
    { name: "word/styles.xml", data: STYLES },
    { name: "word/numbering.xml", data: numbering(content.lists) },
  ], { deflate: true });
}

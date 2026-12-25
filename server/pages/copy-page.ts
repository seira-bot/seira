// The page a document or a sheet is shared as. It only shows what the original shows: no script, nothing loaded from
// anywhere, no formulas, and no names or ids of who wrote it.
import { APP_THEME_STYLE } from "../../shared/app-frame/helper.ts";
import type { DocumentBlockContent, DocumentState } from "../../shared/document.ts";
import { parseInline, type InlineMark } from "../../shared/document-inline.ts";
import { PAGE_MAX_BYTES } from "../../shared/published-page.ts";
import { redactSecretsInText } from "../../shared/redact.ts";
import { alignsRight, shownCell } from "../../shared/sheet-format.ts";
import { createEvaluator } from "../../shared/sheet-formula.ts";
import { cellAddress, columnName, parseCellAddress, type SheetState, type SheetTab } from "../../shared/sheet.ts";
import { intlLocale } from "../language.ts";
import { xml } from "../office-xml.ts";
import { serverLine } from "../server-lines.ts";
import type { PageFile } from "./bundle.ts";
import { hideSecrets, type ShownText } from "./copy-secrets.ts";

export class CopyTooBig extends Error {}

const CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
/** Reading formatted text holds up everyone on this server, so past this many milliseconds the rest shows as it was typed. */
const PARSE_MS = 1_000;
const COLUMN_WIDTH = 104;
/** Room for one character of a number, and for a cell's padding, in pixels. */
const DIGIT_WIDTH = 9, CELL_PADDING = 22;

const STYLE = `${APP_THEME_STYLE}
*{box-sizing:border-box}
body{margin:0;background:var(--color-background-primary);color:var(--color-text-primary);font:1rem/1.6 var(--font-sans);-webkit-text-size-adjust:100%;overflow-wrap:break-word}
main{max-width:46rem;margin:0 auto;padding:clamp(1.25rem,5vw,3.5rem) clamp(1rem,4vw,2rem)}
h1,h2,h3,h4{line-height:1.3;margin:1.75rem 0 .5rem}h1{font-size:1.9rem;margin:0}h2{font-size:1.45rem}h3{font-size:1.2rem}h4{font-size:1rem}
time{display:block;margin:.35rem 0 2rem;font-size:.875rem;color:var(--color-text-secondary)}
p,blockquote,pre,.scroll{margin:.75rem 0}a{color:light-dark(#0a58ca,#8ab4f8)}
ul,ol{margin:.25rem 0;padding-inline-start:1.6rem}li{margin:.25rem 0}
.plain{list-style:none}.plain>input{margin-block:0;margin-inline:-1.35rem .5rem}.missing{color:var(--color-text-secondary)}
blockquote{padding-inline-start:1rem;border-inline-start:3px solid var(--color-border-primary);color:var(--color-text-secondary);font-style:italic}
code,pre{font-family:var(--font-mono);font-size:.9em;background:var(--color-background-secondary);border-radius:.35rem}code{padding:.1em .3em}pre{padding:.85rem 1rem;white-space:pre-wrap}
hr{border:0;border-top:1px solid var(--color-border-primary);margin:2rem 0}
.scroll{overflow:auto}table{border-collapse:separate;border-spacing:0}
th,td{padding:.4rem .65rem;border-bottom:1px solid var(--color-border-primary);text-align:start;vertical-align:top;background:var(--color-background-primary)}
.text{font-size:.94rem}.text :is(th,td){min-width:5rem}.text th{font-weight:600;background:var(--color-background-secondary)}
.sheet{max-width:none}.tabs{display:flex;flex-wrap:wrap;gap:.25rem}.tabs>section{order:1;flex:0 0 100%;min-width:0;display:none}.tabs h2{display:none}
.tabs>input{position:absolute;opacity:0}.tabs>label{padding:.4rem .9rem;border-radius:.6rem;color:var(--color-text-secondary);cursor:pointer}
.tabs>:checked+label{background:var(--color-background-secondary);color:var(--color-text-primary);font-weight:600}.tabs>:focus-visible+label{outline:2px solid light-dark(#0a58ca,#8ab4f8)}
.tabs>:checked+label+section{display:block}
.grid{width:fit-content;max-width:100%;max-height:max(18rem,calc(100dvh - 15rem));border:1px solid var(--color-border-primary);border-radius:.6rem}
.grid table{table-layout:fixed;font-size:.875rem;line-height:1.4;font-variant-numeric:tabular-nums}
.grid :is(th,td){height:2rem;font-weight:inherit;white-space:pre-wrap;unicode-bidi:plaintext}.grid thead tr:last-child th{border-bottom-width:2px}
.grid .bold{font-weight:700}.grid .left{text-align:left}.grid .center{text-align:center}.grid .right{text-align:right}
.grid :is(.yellow,.orange,.pink,.green,.blue,.purple){color:#1b1b1d}.grid .gray{background:color-mix(in srgb,var(--color-text-primary) 9%,var(--color-background-primary))}
.grid .yellow{background:#fbe38e}.grid .orange{background:#fbd0a6}.grid .pink{background:#f9c9d6}.grid .green{background:#bfe8c8}.grid .blue{background:#bcdcfb}.grid .purple{background:#dccdf8}
@media print{:root{color-scheme:light;print-color-adjust:exact}main{padding:0}.tabs,.tabs>section,.tabs h2{display:block}.tabs>label{display:none}.scroll,.grid{max-height:none;overflow:visible;border:0}h1,h2,h3,h4{break-after:avoid}tr{break-inside:avoid}}`;

/** Security: a link goes to a web or mail address or nowhere. `inside` is markup already. */
function link(address: string, inside: string): string {
  const url = URL.canParse(address) ? new URL(address) : null;
  return url && /^(?:https?|mailto):$/.test(url.protocol) ? `<a href="${xml(url.href)}" rel="nofollow noreferrer">${inside}</a>` : inside;
}

const TAG: Record<InlineMark, string> = { bold: "strong", italic: "em", strike: "s", code: "code" };

interface Piece {
  text: string;
  marks: readonly InlineMark[];
  href?: string;
  /** The text is the caption of a picture that stands here. */
  picture?: true;
}

/** A text of a document, and the pieces it was read into. `whole` is what it says before anything in it is hidden. */
interface Words extends ShownText { whole: string; pieces: Piece[] }
/** The texts of each block: a table's are rows of cells. */
type DocumentTexts = ReadonlyArray<Words | Words[][]>;

const asTyped = (text: string, col = 0): Words => ({ text, whole: text, pieces: [{ text, marks: [] }], col });
const FORMATTED: ReadonlySet<string> = new Set(["heading", "paragraph", "bullet", "numbered", "todo", "quote"]);

function readDocument(blocks: readonly DocumentBlockContent[]): DocumentTexts {
  const until = performance.now() + PARSE_MS;
  const read = (source: string, col: number): Words => {
    if (performance.now() > until) return asTyped(source, col);
    const pieces = parseInline(source).map((one): Piece => {
      if ("text" in one) return one;
      const picture = /^!\[(.*)\]\(/s.exec(one.raw);
      // A formula and an HTML tag show as they were typed.
      return picture ? { text: picture[1]!, marks: [], picture: true } : { text: one.raw, marks: [] };
    });
    const text = pieces.map((one) => one.text).join("");
    return { text, whole: text, pieces, col };
  };
  return blocks.map((block) => (block.type === "table" ? (block.rows ?? []).map((row) => row.map(read))
    : FORMATTED.has(block.type) ? read(block.text ?? "", 0) : asTyped(block.text ?? "")));
}

/** Hides what looks like a password or a key in a document's texts and in the addresses of its links. */
function hideInDocument(title: ShownText, texts: DocumentTexts): boolean {
  let hidden = false;
  for (const one of texts.flat(2)) {
    // Signs that show as they were typed can stand in the middle of a key.
    const bare = one.text.replace(/[*~`]+/g, "");
    if (bare !== one.text && redactSecretsInText(one.text) === one.text && redactSecretsInText(bare) !== bare) Object.assign(one, asTyped(bare, one.col));
    for (const piece of one.pieces) {
      if (piece.href === undefined || redactSecretsInText(piece.href) === piece.href) continue;
      delete piece.href;
      hidden = true;
    }
  }
  return hideSecrets([title, ...texts]) || hidden;
}

/** The pieces from one place in their text to another. */
function cut(pieces: readonly Piece[], from: number, to: number): Piece[] {
  let at = 0;
  return pieces.flatMap((piece) => {
    const text = piece.text.slice(Math.max(from - at, 0), Math.max(to - at, 0));
    at += piece.text.length;
    return text ? [{ ...piece, text }] : [];
  });
}

/** `missing` is the line in place of what a copy can't show. */
function drawDocument(blocks: readonly DocumentBlockContent[], texts: DocumentTexts, missing: string, add: (part: string) => void): void {
  const notShown = (what: string) => `<span class="missing">[${xml(missing)}${what ? `: ${xml(what)}` : ""}]</span>`;
  const piece = ({ text, marks, picture }: Piece): string => (picture ? notShown(text)
    : marks.reduceRight((inside, mark) => `<${TAG[mark]}>${inside}</${TAG[mark]}>`, xml(text).replaceAll("\n", "<br>")));
  const formatted = (pieces: readonly Piece[]): string => {
    let out = "";
    for (let from = 0, to; from < pieces.length; from = to) {
      const { href } = pieces[from]!;
      for (to = from + 1; to < pieces.length && pieces[to]!.href === href;) to++;
      const inside = pieces.slice(from, to).map(piece).join("");
      out += href === undefined ? inside : link(href, inside);
    }
    return out;
  };
  const words = ({ text, whole, pieces }: Words): string => {
    if (text === whole) return formatted(pieces);
    // Around what is hidden, the words keep their formatting.
    const most = Math.min(text.length, whole.length);
    let head = 0, tail = 0;
    while (head < most && text[head] === whole[head]) head++;
    while (tail < most - head && text.at(-1 - tail) === whole.at(-1 - tail)) tail++;
    return formatted([...cut(pieces, 0, head), { text: text.slice(head, text.length - tail), marks: [] }, ...cut(pieces, whole.length - tail, whole.length)]);
  };
  // The lists open now, one a depth, each with its last item still open for a deeper list.
  const lists: string[] = [], counts: number[] = [];
  const close = (depth: number) => { while (lists.length > depth) add(`</li></${lists.pop()}>`); };
  blocks.forEach((block, index) => {
    const own = texts[index]!, one = "text" in own ? own : asTyped("");
    if (block.type === "bullet" || block.type === "numbered" || block.type === "todo") {
      const depth = block.indent ?? 0, tag = block.type === "numbered" ? "ol" : "ul";
      close(depth + 1);
      counts.length = Math.min(counts.length, depth + 1);
      if (lists.length > depth && lists[depth] !== tag) close(depth);
      if (lists.length > depth) add("</li>");
      while (lists.length < depth) { add('<ul><li class="plain">'); lists.push("ul"); }
      if (lists.length === depth) { add(`<${tag}>`); lists.push(tag); }
      if (block.type === "todo") {
        add(`<li dir="auto" class="plain"><input type="checkbox" disabled${block.checked ? ` checked><s>${words(one)}</s>` : `>${words(one)}`}`);
      } else if (block.type === "numbered") {
        counts[depth] = (counts[depth] ?? 0) + 1;
        add(`<li dir="auto" value="${counts[depth]}">${words(one)}`);
      } else add(`<li dir="auto">${words(one)}`);
      return;
    }
    close(0);
    counts.length = 0;
    switch (block.type) {
      case "heading": add(`<h${(block.level ?? 1) + 1} dir="auto">${words(one)}</h${(block.level ?? 1) + 1}>`); break;
      case "quote": add(`<blockquote dir="auto">${words(one)}</blockquote>`); break;
      case "code": add(`<pre>${xml(one.text)}</pre>`); break;
      case "divider": add("<hr>"); break;
      case "table": {
        const row = (cells: readonly Words[], open: string, tag: string) => `<tr>${cells.map((cell) => `<${open} dir="auto">${words(cell)}</${tag}>`).join("")}</tr>`;
        const [head = [], ...rows] = "text" in own ? [] : own;
        add(`<div class="scroll" tabindex="0"><table class="text"><thead>${row(head, 'th scope="col"', "th")}</thead><tbody>`);
        for (const cells of rows) add(row(cells, "td", "td"));
        add("</tbody></table></div>");
        break;
      }
      case "paragraph": add(`<p dir="auto">${words(one) || "<br>"}</p>`); break;
      default: add(`<p dir="auto">${notShown(one.text)}</p>`);
    }
  });
  close(0);
}

/** The cells of a tab that show something, by row, each row in column order. */
function shownRows(tab: SheetTab): { rows: number[][]; columns: number } {
  const rows: number[][] = [];
  let columns = 0;
  const show = (address: string) => {
    const { row, col } = parseCellAddress(address)!;
    (rows[row] ??= []).push(col);
    columns = Math.max(columns, col + 1);
  };
  for (const [address, cell] of Object.entries(tab.cells)) if (cell.v !== "") show(address);
  for (const [address, style] of Object.entries(tab.styles ?? {})) if (style.fill && !tab.cells[address]?.v) show(address);
  for (const row of rows) row?.sort((a, b) => a - b);
  return { rows, columns };
}

/** Rows and columns kept in view stay there only in a window where they take at most half of it. */
function keptInView(table: string, widths: readonly number[], rows: number, columns: number): string {
  let css = rows ? `@media screen and (min-height:${rows * 64}px){#${table} thead{position:sticky;top:0;z-index:2}}` : "";
  let from = 0, cells = "";
  for (let col = 0; col < columns; col++) {
    cells += `#${table} tr>:nth-child(${col + 1}){position:sticky;inset-inline-start:${from}px;z-index:1${col === columns - 1 ? ";border-inline-end:2px solid var(--color-border-primary)" : ""}}`;
    from += widths[col]!;
  }
  if (cells) css += `@media screen and (min-width:${from * 2}px){${cells}}`;
  return css;
}

/** A tab as the page shows it: its name, the width of each column, and what each cell says and looks like. */
interface TabTexts { name: ShownText; widths: number[]; lines: Array<Array<{ col: number; text: string; look: string }>> }

function readSheet(sheet: SheetState, locale: string): TabTexts[] {
  const evaluator = createEvaluator(sheet.tabs);
  return sheet.tabs.map((tab) => {
    const { rows, columns } = shownRows(tab);
    const letters = Array.from({ length: columns }, (_, col) => columnName(col)), widths = letters.map((letter) => tab.widths?.[letter] ?? COLUMN_WIDTH);
    const lines = Array.from(rows, (cols: number[] = [], row) => cols.map((col) => {
      const address = cellAddress({ row, col }), typed = tab.cells[address]?.v ?? "", style = tab.styles?.[address];
      const { text, value } = shownCell(typed, typed === "" ? null : evaluator.value(tab.id, address), tab.formats?.[letters[col]!], locale), number = alignsRight(value);
      // Text wraps in its column. A number broken over two lines would read as two, so its column grows instead.
      if (number) widths[col] = Math.max(widths[col]!, text.length * DIGIT_WIDTH + CELL_PADDING);
      return { col, text, look: [style?.bold ? "bold" : "", style?.fill ?? "", style?.align ?? (number ? "right" : "")].filter(Boolean).join(" ") };
    }));
    return { name: { text: tab.name }, widths, lines };
  });
}

/** The tabs as tables. Returns the styles that belong to them. */
function drawSheet(sheet: SheetState, texts: readonly TabTexts[], add: (part: string) => void): string {
  const many = sheet.tabs.length > 1;
  let css = "";
  if (many) add('<div class="tabs">');
  sheet.tabs.forEach((tab, index) => {
    const { name: { text }, widths, lines } = texts[index]!, name = xml(text), table = `t${index}`, columns = widths.length;
    if (many) add(`<input type="radio" name="tab" id="tab${index}"${index ? "" : " checked"}><label for="tab${index}"><bdi>${name}</bdi></label>`);
    add(`<section>${many || !/^Sheet ?1$/i.test(tab.name) ? `<h2 dir="auto">${name}</h2>` : ""}`);
    if (columns) {
      const heads = Math.min(tab.frozen?.rows ?? 0, lines.length), kept = Math.min(tab.frozen?.columns ?? 0, columns);
      css += keptInView(table, widths, heads, kept);
      add(`<div class="scroll grid" tabindex="0"><table id="${table}" aria-label="${name}" style="width:${widths.reduce((sum, width) => sum + width, 0)}px"><colgroup>${widths.map((width) => `<col style="width:${width}px">`).join("")}</colgroup>${heads ? "<thead>" : "<tbody>"}`);
      lines.forEach((cells, row) => {
        if (row > 0 && row === heads) add("</thead><tbody>");
        const tag = row < heads ? 'th scope="col"' : "td";
        let next = 0;
        const empty = (until: number) => {
          for (; next < Math.min(kept, until); next++) add(`<${tag}>`);
          // One wide cell stands in for a run of empty ones, so a value far away doesn't make a page of empty cells.
          if (next < until) add(until - next > 1 ? `<${tag} colspan="${until - next}">` : `<${tag}>`);
          next = until;
        };
        add("<tr>");
        for (const { col, text, look } of cells) {
          empty(col);
          add(`<${tag}${look ? ` class="${look}"` : ""}>${xml(text)}`);
          next = col + 1;
        }
        empty(columns);
      });
      add(`${heads === lines.length ? "</thead>" : "</tbody>"}</table></div>`);
    }
    add("</section>");
  });
  if (many) add("</div>");
  return css;
}

/** A document or a sheet as one read-only page, dated today, in the language given. Text that looks like a password or a
 * key is hidden, and `masked` says so. Throws CopyTooBig past what a page may hold. */
export function copyPage(original: DocumentState | SheetState, language: string | undefined): { title: string; files: PageFile[]; masked: boolean } {
  const locale = intlLocale(language), now = new Date();
  let masked: boolean, size = 0, css = "";
  const parts: string[] = [];
  const add = (part: string) => {
    size += part.length;
    if (size > PAGE_MAX_BYTES) throw new CopyTooBig();
    parts.push(part);
  };
  const name: ShownText = { text: original.title };
  // Security: everything is read before anything is drawn, since a key can run over many blocks or cells.
  if ("tabs" in original) {
    const tabs = readSheet(original, locale);
    masked = hideSecrets([name, ...tabs.flatMap((tab) => [tab.name, tab.lines])]);
    css = drawSheet(original, tabs, add);
  } else {
    const texts = readDocument(original.blocks);
    masked = hideInDocument(name, texts);
    drawDocument(original.blocks, texts, serverLine(language, "server.document.notInCopy"), add);
  }
  const title = name.text;
  const page = `<!DOCTYPE html><html lang="${xml(locale)}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>${xml(title)}</title><style>${STYLE}${css}</style></head><body><main${"tabs" in original ? ' class="sheet"' : ""}>`
    + `<h1 dir="auto">${xml(title)}</h1><time datetime="${now.toISOString()}">${xml(now.toLocaleDateString(locale, { dateStyle: "long" }))}</time>${parts.join("")}</main></body></html>`;
  const data = Buffer.from(page);
  if (data.byteLength > PAGE_MAX_BYTES) throw new CopyTooBig();
  return { title, files: [{ path: "index.html", data }], masked };
}

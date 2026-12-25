import { fromMarkdown, type Options } from "mdast-util-from-markdown";
import remarkGfm from "remark-gfm";

/** Text is what the person typed, character for character. */
export type PersonInline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong" | "emphasis" | "spoiler"; children: PersonInline[] }
  | { kind: "link"; url: string; children: PersonInline[] };

export interface PersonListItem {
  text: string;
  children: PersonListItem[];
}

export type PersonBlock =
  | { kind: "text"; text: string }
  | { kind: "code"; code: string; info: string }
  | { kind: "quote"; blocks: PersonBlock[] }
  | { kind: "list"; items: PersonListItem[] };

const MAX_FORMATTED_CHARS = 50_000;
/** The parser compares every mark with the ones before it, so its time grows with the square of their number. */
const MAX_MARKS = 2_000;
const MAX_QUOTE_DEPTH = 5;
const MAX_LIST_DEPTH = 8;

const FENCE = /^( {0,3})(`{3,})([^`]*)$/;
/** ">5" and ">_<" are words, not a quote. */
const QUOTE = /^ {0,3}>(?:[ \t]|$)/;
const ITEM = /^([ \t]*)[-*][ \t]+(?=\S)/;
const RULE = /^[ \t]*([-*])(?:[ \t]*\1)+[ \t]*$/;

const width = (indent: string) => indent.replaceAll("\t", "    ").length;
const listItem = (line: string) => (RULE.test(line) ? null : ITEM.exec(line));

/** The blocks of a message: code, quotes and bullet lists. Every other line stays text, headings and numbered lines too. */
export function personBlocks(text: string, depth = 0): PersonBlock[] {
  if (text.length > MAX_FORMATTED_CHARS) return [{ kind: "text", text }];
  const lines = text.split("\n");
  const blocks: PersonBlock[] = [];
  let plain: string[] = [];
  const flush = (last: boolean) => {
    let start = 0;
    let end = plain.length;
    if (blocks.length) while (start < end && !plain[start]!.trim()) start += 1;
    if (!last) while (end > start && !plain[end - 1]!.trim()) end -= 1;
    const run = plain.slice(start, end).join("\n");
    if (run.trim() || (last && !blocks.length)) blocks.push({ kind: "text", text: run });
    plain = [];
  };
  let unclosed = Infinity;
  let at = 0;
  while (at < lines.length) {
    const line = lines[at]!;
    const fence = FENCE.exec(line);
    if (fence && fence[2]!.length < unclosed) {
      const ticks = fence[2]!.length;
      const close = lines.findIndex((other, index) => {
        if (index <= at) return false;
        const end = FENCE.exec(other);
        return end !== null && !end[3]!.trim() && end[2]!.length >= ticks;
      });
      if (close !== -1) {
        flush(false);
        const indent = new RegExp(`^ {0,${fence[1]!.length}}`);
        blocks.push({ kind: "code", code: lines.slice(at + 1, close).map((code) => code.replace(indent, "")).join("\n"), info: fence[3]!.trim() });
        at = close + 1;
        continue;
      }
      unclosed = ticks;
    }
    if (depth < MAX_QUOTE_DEPTH && QUOTE.test(line)) {
      let end = at;
      while (end < lines.length && QUOTE.test(lines[end]!)) end += 1;
      const inner = lines.slice(at, end).map((quoted) => quoted.replace(QUOTE, "")).join("\n");
      if (inner.trim()) {
        flush(false);
        blocks.push({ kind: "quote", blocks: personBlocks(inner, depth + 1) });
        at = end;
        continue;
      }
    }
    const first = listItem(line);
    if (first && width(first[1]!) <= 3) {
      flush(false);
      const list = readList(lines, at);
      blocks.push({ kind: "list", items: list.items });
      at = list.end;
      continue;
    }
    plain.push(line);
    at += 1;
  }
  flush(true);
  return blocks;
}

function readList(lines: readonly string[], from: number): { items: PersonListItem[]; end: number } {
  const items: PersonListItem[] = [];
  const open: { item: PersonListItem; indent: number; content: number }[] = [];
  let at = from;
  for (; at < lines.length; at += 1) {
    const line = lines[at]!;
    const match = listItem(line);
    if (match) {
      const indent = width(match[1]!);
      while (open.length && (indent < open.at(-1)!.indent + 2 || open.length >= MAX_LIST_DEPTH)) open.pop();
      const item: PersonListItem = { text: line.slice(match[0].length), children: [] };
      (open.at(-1)?.item.children ?? items).push(item);
      open.push({ item, indent, content: indent + 2 });
      continue;
    }
    const current = open.at(-1)!;
    const lead = /^[ \t]*/.exec(line)![0];
    if (!line.trim() || width(lead) < current.content || FENCE.test(line)) break;
    current.item.text += `\n${line.slice(lead.length)}`;
  }
  return { items, end: at };
}

type Extensions = NonNullable<Options["extensions"]>;
type SyntaxExtension = Exclude<Extensions[number], unknown[]>;

const gfm: { micromarkExtensions?: SyntaxExtension[]; fromMarkdownExtensions?: unknown[] } = {};
remarkGfm.call({ data: () => gfm } as never, { singleTilde: false });
const TILDE = 126;
const spoilers = (gfm.micromarkExtensions ?? []).map(({ text, insideSpan, attentionMarkers }): SyntaxExtension => (
  { text: { [TILDE]: text?.[TILDE] }, insideSpan, attentionMarkers }
));

const PARSE: Options = {
  extensions: [...spoilers, { disable: { null: [
    "autolink", "blockQuote", "characterEscape", "characterReference", "codeFenced", "codeIndented", "definition",
    "hardBreakEscape", "headingAtx", "htmlFlow", "htmlText", "labelStartImage", "list", "setextUnderline", "thematicBreak",
  ] } }],
  mdastExtensions: [{
    enter: { strikethrough(token) { this.enter({ type: "delete", children: [] }, token); } },
    exit: { strikethrough(token) { this.exit(token); } },
  }],
};

interface Node {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: Node[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

const MARKS = /[*_~`[]/;
const parsed = (source: string) => source.length <= MAX_FORMATTED_CHARS && MARKS.test(source) && source.split(/[*_~[]/, MAX_MARKS + 2).length <= MAX_MARKS + 1;
const WORD = /[A-Za-z0-9_$]/;

/** Marks inside a word, a sum, a path or a file pattern (2*3*4, src/*.ts, __init__.py) are what the person means to show. */
function standsAlone(source: string, start: number, end: number): boolean {
  const before = source[start - 1] ?? "";
  const after = source[end] ?? "";
  if (WORD.test(before) || /[\\/.]/.test(before) || WORD.test(after) || /[\\/]/.test(after)) return false;
  if (/[.:]/.test(after) && WORD.test(source[end + 1] ?? "")) return false;
  // "^_^ and ^_^" and "(*) one, (*) two" repeat one sign: its marks stand between the same two characters.
  return !(before && after && before !== source[start] && before === source[end - 2] && after === source[start + 1]);
}

/** `list[0](item)`, an unfinished link and a path are not links: the server opens no file for a link that a person wrote. */
function linkTarget(source: string, start: number, url: string): boolean {
  return /^(?:https?:|mailto:|obsidian:\/\/)/i.test(url) && !/[A-Za-z0-9_$!)\]]/.test(source[start - 1] ?? "");
}

/** `names`: where the message names a bot, a person or a thread. A mark that belongs to a name is a part of the name. */
export function personInline(source: string, names: readonly (readonly [start: number, end: number])[] = []): PersonInline[] {
  if (!parsed(source)) return source ? [{ kind: "text", text: source }] : [];
  const insideName = new Uint8Array(source.length + 1);
  for (const [start, end] of names) insideName.fill(1, start + 1, end);
  const inside = (nodes: readonly Node[], from: number, to: number): PersonInline[] => {
    const out: PersonInline[] = [];
    const typed = (start: number, end: number) => {
      if (end <= start) return;
      const last = out.at(-1);
      if (last?.kind === "text") last.text += source.slice(start, end);
      else out.push({ kind: "text", text: source.slice(start, end) });
    };
    const add = (parts: readonly PersonInline[]) => {
      for (const part of parts) {
        const last = out.at(-1);
        if (part.kind === "text" && last?.kind === "text") last.text += part.text;
        else out.push(part);
      }
    };
    let at = from;
    for (const node of nodes) {
      const start = node.position?.start.offset ?? at;
      const end = node.position?.end.offset ?? start;
      typed(at, start);
      at = end;
      const children = node.children ?? [];
      const contents = () => inside(children, children[0]?.position?.start.offset ?? end, children.at(-1)?.position?.end.offset ?? end);
      const asTyped = () => inside(children, start, end);
      if (node.type !== "paragraph" && (insideName[start] || insideName[end])) {
        if (children.length) add(asTyped());
        else typed(start, end);
        continue;
      }
      switch (node.type) {
        case "paragraph":
          add(asTyped());
          break;
        case "inlineCode":
          out.push({ kind: "code", text: node.value ?? "" });
          break;
        case "strong":
        case "emphasis":
          add(standsAlone(source, start, end) && !(node.type === "strong" && source[start] === "_") ? [{ kind: node.type, children: contents() }] : asTyped());
          break;
        case "delete":
          out.push({ kind: "spoiler", children: contents() });
          break;
        case "link":
          if (children.length && !node.title && linkTarget(source, start, node.url ?? "")) out.push({ kind: "link", url: node.url!, children: contents() });
          else typed(start, end);
          break;
        default:
          typed(start, end);
      }
    }
    typed(at, to);
    return out;
  };
  return inside((fromMarkdown(source.replace(/^\uFEFF/, "\u200B"), PARSE) as Node).children ?? [], 0, source.length);
}

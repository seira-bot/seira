import { fromMarkdown, type Options as ParseOptions } from "mdast-util-from-markdown";
import { defaultHandlers, toMarkdown, type Handle } from "mdast-util-to-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";

export type InlineMark = "bold" | "italic" | "strike" | "code";

/** A piece of a block's text as the editor shows it. `text` "\n" is a line break. `raw` is Markdown that the editor shows
 * but does not take apart: a formula, an inline picture, an HTML tag. */
export type InlinePiece =
  | { text: string; marks: readonly InlineMark[]; href?: string }
  | { raw: string };

export interface MarkdownNode { type: string; value?: string; url?: string; children?: MarkdownNode[]; position?: { start: { offset?: number }; end: { offset?: number } } }
type Extension = NonNullable<ParseOptions["extensions"]>[number];

function inlineOnly(plugin: (this: never, options?: never) => unknown, options?: object): { micromark: Extension; mdast: unknown[] } {
  const data: { micromarkExtensions?: unknown[]; fromMarkdownExtensions?: unknown[] } = {};
  plugin.call({ data: () => data } as never, options as never);
  const whole = (data.micromarkExtensions?.[0] ?? {}) as { extensions?: unknown; text?: unknown; insideSpan?: unknown; attentionMarkers?: unknown };
  return { micromark: { text: whole.text, insideSpan: whole.insideSpan, attentionMarkers: whole.attentionMarkers } as Extension, mdast: data.fromMarkdownExtensions ?? [] };
}
const GFM = inlineOnly(remarkGfm as never, { singleTilde: false });
const MATH = inlineOnly(remarkMath as never);
const NO_BLOCKS: Extension = { disable: { null: ["list", "blockQuote", "codeFenced", "codeIndented", "definition", "headingAtx", "htmlFlow", "setextUnderline", "thematicBreak"] } };
/** How a block's text is read: its type says what it is, so "1986. A year" stays a sentence, not a list. */
export const INLINE_MARKDOWN = { extensions: [NO_BLOCKS, GFM.micromark], mdastExtensions: GFM.mdast } as ParseOptions;
const WITH_MATH = { extensions: [NO_BLOCKS, GFM.micromark, MATH.micromark], mdastExtensions: [...GFM.mdast, ...MATH.mdast] } as ParseOptions;

/** Micromark slows down on text dense with marks, so a text with more of them than this shows as it is written. */
const MARKS_MAX = 1_000;
const MARK = /[*_~`[\]<>!\\&$\n]/g;

/** The text has so many marks that it shows as it is written. */
export const shownAsWritten = (source: string): boolean => (source.match(MARK)?.length ?? 0) > MARKS_MAX;

/** Tables, notes, task boxes and strikethrough, without the search for bare addresses: that takes seconds on a long text. */
const EXPORTED = (() => {
  const data: { micromarkExtensions?: Extension[]; fromMarkdownExtensions?: unknown[] } = {};
  remarkGfm.call({ data: () => data } as never, { singleTilde: false });
  const SIGNS = ["[", "]", "~"].map((sign) => sign.charCodeAt(0));
  const extensions = (data.micromarkExtensions ?? []).map((extension) => ({ ...extension, text: Object.fromEntries(Object.entries(extension.text ?? {}).filter(([code]) => SIGNS.includes(Number(code)))) }) as Extension);
  const mdast = (data.fromMarkdownExtensions ?? []).flat().map((extension) => ({ ...(extension as object), transforms: [] }));
  return { extensions, mdast };
})();
const NO_CODE: Extension = { disable: { null: ["codeIndented"] } };
const BARE_ADDRESS = /(?:https?:\/\/|www\.)[^\s<]*/gi;

/** Every way a block's text can be taken apart: as the app shows it, with and without formulas, and `exported`, the block
 * in a Markdown file, where another program reads lists, headings and definitions in it too. A bare web or mail address
 * stays text. `text` is what the positions in `tree` count in. */
export function markdownReadings(source: string, exported: string): { text: string; tree: MarkdownNode }[] {
  // A program that links a bare address takes its backquotes into it, and then they start no code.
  const both = (text: string) => new Set([text, text.replace(BARE_ADDRESS, (address) => address.replace(/[`$]/g, "x"))]);
  const read = (text: string, extensions: Extension[]) => ({ text, tree: fromMarkdown(text, { extensions, mdastExtensions: [...EXPORTED.mdast, ...MATH.mdast] } as ParseOptions) as MarkdownNode });
  return [
    ...[...both(source)].flatMap((text) => [read(text, [NO_BLOCKS, ...EXPORTED.extensions]), ...(text.includes("$") ? [read(text, [NO_BLOCKS, ...EXPORTED.extensions, MATH.micromark])] : [])]),
    ...[...both(exported)].map((text) => read(text, [...EXPORTED.extensions, NO_CODE])),
  ];
}

const isFormula = (value: string) => /[\\^_={}]/.test(value);
const formulas = (node: MarkdownNode): MarkdownNode[] => (node.type === "inlineMath" || node.type === "math" ? [node] : (node.children ?? []).flatMap(formulas));

/** Reads a block's inline Markdown. Dollar signs around something that is no formula, such as two prices, stay text. */
export function parseInline(source: string): InlinePiece[] {
  if (!source) return [];
  if (shownAsWritten(source)) return pieces([{ type: "text", value: source }], source, [], undefined);
  let tree = fromMarkdown(source, source.includes("$") ? WITH_MATH : INLINE_MARKDOWN) as MarkdownNode;
  if (formulas(tree).some((one) => !isFormula(one.value ?? ""))) tree = fromMarkdown(source, INLINE_MARKDOWN) as MarkdownNode;
  const out: InlinePiece[] = [];
  for (const paragraph of tree.children ?? []) {
    if (out.length) out.push({ text: "\n", marks: [] }, { text: "\n", marks: [] });
    out.push(...pieces(paragraph.children ?? [paragraph], source, [], undefined));
  }
  return join(out);
}

const MARK_OF: Record<string, InlineMark> = { strong: "bold", emphasis: "italic", delete: "strike" };

function pieces(nodes: readonly MarkdownNode[], source: string, marks: readonly InlineMark[], href: string | undefined): InlinePiece[] {
  const text = (value: string, extra: readonly InlineMark[] = []): InlinePiece[] => value.split(/(\n)/).filter(Boolean)
    .map((part) => ({ text: part, marks: ORDER.filter((mark) => marks.includes(mark) || extra.includes(mark)), ...(href === undefined ? {} : { href }) }));
  return nodes.flatMap((node): InlinePiece[] => {
    const mark = MARK_OF[node.type];
    if (mark) return pieces(node.children ?? [], source, marks.includes(mark) ? marks : [...marks, mark], href);
    if (node.type === "text") return text(node.value ?? "");
    if (node.type === "break") return text("\n");
    if (node.type === "inlineCode") return text(node.value ?? "", ["code"]);
    if (node.type === "link") return pieces(node.children ?? [], source, marks, node.url ?? "");
    const from = node.position?.start.offset, to = node.position?.end.offset;
    return from === undefined || to === undefined ? text(node.value ?? "") : [{ raw: source.slice(from, to) }];
  });
}

const sameStyle = (a: InlinePiece, b: InlinePiece) => "text" in a && "text" in b && a.href === b.href
  && a.marks.length === b.marks.length && a.marks.every((mark) => b.marks.includes(mark));

function join(list: readonly InlinePiece[]): InlinePiece[] {
  const out: InlinePiece[] = [];
  for (const piece of list) {
    const last = out.at(-1);
    if (last && "text" in last && "text" in piece && piece.text !== "\n" && last.text !== "\n" && sameStyle(last, piece)) out[out.length - 1] = { ...last, text: last.text + piece.text };
    else out.push(piece);
  }
  return out;
}

const ORDER: readonly InlineMark[] = ["bold", "italic", "strike", "code"];
const WRAPS = ["link", "bold", "italic", "strike"] as const;
type Wrap = (typeof WRAPS)[number];
const NODE_OF: Record<Exclude<Wrap, "link">, string> = { bold: "strong", italic: "emphasis", strike: "delete" };

/** Spaces at the edge of a mark can't be inside it in Markdown, so they go outside. */
function trimMarks(list: readonly InlinePiece[]): InlinePiece[] {
  let out = [...list];
  for (const mark of ["bold", "italic", "strike"] as const) {
    const has = (piece: InlinePiece | undefined) => !!piece && "text" in piece && piece.marks.includes(mark);
    const next: InlinePiece[] = [];
    out.forEach((piece, index) => {
      if (!has(piece) || !("text" in piece)) return void next.push(piece);
      const without = piece.marks.filter((one) => one !== mark);
      const blankTo = (step: -1 | 1) => {
        for (let at = index + step; has(out[at]); at += step) if ((out[at] as { text: string }).text.trim()) return false;
        return true;
      };
      const start = blankTo(-1) ? /^\s*/.exec(piece.text)![0].length : 0;
      const end = blankTo(1) ? Math.max(start, piece.text.trimEnd().length) : piece.text.length;
      const part = (text: string, marks: readonly InlineMark[]) => { if (text) next.push({ ...piece, text, marks }); };
      part(piece.text.slice(0, start), without);
      part(piece.text.slice(start, end), piece.marks);
      part(piece.text.slice(end), without);
    });
    out = next;
  }
  return out;
}

const wrapOf = (piece: InlinePiece, wrap: Wrap) => ("raw" in piece ? undefined : wrap === "link" ? piece.href : piece.marks.includes(wrap) ? wrap : undefined);

/** The pieces as a Markdown tree. The mark that goes on longest is the outer one, so no mark closes in the middle of another. */
function tree(list: readonly InlinePiece[], open: readonly Wrap[] = []): object[] {
  const out: object[] = [];
  for (let from = 0; from < list.length;) {
    const piece = list[from]!;
    let to = from, outer: Wrap | undefined;
    for (const wrap of WRAPS) {
      const value = open.includes(wrap) ? undefined : wrapOf(piece, wrap);
      if (value === undefined) continue;
      let end = from + 1;
      while (end < list.length && wrapOf(list[end]!, wrap) === value) end += 1;
      if (end > to) { to = end; outer = wrap; }
    }
    if (outer) {
      const children = tree(list.slice(from, to), [...open, outer]);
      out.push(outer === "link" ? { type: "link", url: wrapOf(piece, "link"), children } : { type: NODE_OF[outer], children });
      from = to;
      continue;
    }
    out.push("raw" in piece ? { type: "html", value: piece.raw } : piece.text === "\n" ? { type: "break" }
      : { type: piece.marks.includes("code") ? "inlineCode" : "text", value: piece.text });
    from += 1;
  }
  return out;
}

/** Escapes that change nothing: an underscore inside a word, and an "&" that starts no character reference. */
const lighten = (text: string) => text.replace(/\\([\s\S])/g, (whole, mark: string, at: number) => {
  if (mark === "_" && /[\p{L}\p{N}]$/u.test(text.slice(Math.max(0, at - 2), at)) && /^[\p{L}\p{N}]/u.test(text.slice(at + 2, at + 4))) return mark;
  return mark === "&" && !/^#?\w+;/.test(text.slice(at + 2, at + 40)) ? mark : whole;
});

const strike: Handle & { peek?: () => string } = (node, _parent, state, info) => {
  const tracker = state.createTracker(info);
  const exit = state.enter("strikethrough" as never);
  let value = tracker.move("~~");
  value += tracker.move(state.containerPhrasing(node as never, { ...tracker.current(), before: value, after: "~" }));
  value += tracker.move("~~");
  exit();
  return value;
};
strike.peek = () => "~";

const WRITE = {
  unsafe: [{ character: "~", inConstruct: "phrasing" }],
  handlers: {
    delete: strike,
    break: () => "\n",
    text: (node: unknown, parent: unknown, state: never, info: never) => lighten((defaultHandlers.text as unknown as (...args: unknown[]) => string)(node, parent, state, info)),
    // A web address written as itself stays bare.
    link: Object.assign((node: { url: string; children: { type: string; value?: string }[] }, parent: unknown, state: never, info: never) => {
      const only = node.children.length === 1 && node.children[0]!.type === "text" ? node.children[0]!.value : undefined;
      if (only !== undefined && only === node.url && /^https?:\/\/[^\s<>*_~()[\]]+[\w/]$/.test(only)) return only;
      return (defaultHandlers.link as unknown as (...args: unknown[]) => string)(node, parent, state, info);
    }, { peek: () => "[" }),
  },
};

/** Writes the pieces as inline Markdown that `parseInline` reads back the same, but for spaces at the ends of a line. */
export function writeInline(list: readonly InlinePiece[]): string {
  const trimmed: InlinePiece[] = [];
  const lines = join(trimMarks(join(list)));
  lines.forEach((piece, index) => {
    if (!("text" in piece) || piece.text === "\n") return void trimmed.push(piece);
    const edge = (one: InlinePiece | undefined) => one === undefined || ("text" in one && one.text === "\n");
    let text = piece.text;
    if (!piece.marks.includes("code")) {
      if (edge(lines[index - 1])) text = text.trimStart();
      if (edge(lines[index + 1])) text = text.trimEnd();
    }
    if (text) trimmed.push({ ...piece, text });
  });
  if (!trimmed.length) return "";
  const write = (from: readonly InlinePiece[], style: (typeof STYLES)[number]) =>
    toMarkdown({ type: "paragraph", children: tree(from) } as never, { ...WRITE, emphasis: style.emphasis, strong: style.strong, unsafe: style.careful ? [...WRITE.unsafe, ...CAREFUL] : WRITE.unsafe } as never).replace(/\n+$/, "");
  const wanted = letters(trimmed);
  for (const style of STYLES) {
    const markdown = write(trimmed, style);
    if (reads(markdown, wanted)) return markdown;
  }
  // Marks that Markdown can't hold here go, never the words.
  return write(join(trimmed.map((piece) => ("text" in piece ? { text: piece.text, marks: piece.marks.filter((mark) => mark === "code") } : piece))), STYLES.at(-1)!);
}

/** Marks that touch each other can read as one run of stars, and then another sign tells them apart. */
const SIGNS = [{ emphasis: "*", strong: "*" }, { emphasis: "_", strong: "*" }, { emphasis: "*", strong: "_" }] as const;
/** A web address in plain text can swallow the signs around it, and dollar signs can read as a formula. */
const CAREFUL = [
  { character: "$", inConstruct: "phrasing" },
  { character: ":", before: "[ps]", after: "\\/", inConstruct: "phrasing" },
  { character: ".", before: "[Ww]", after: "[\\-.\\w]", inConstruct: "phrasing" },
  { character: "@", before: "[+\\-.\\w]", after: "[\\-.\\w]", inConstruct: "phrasing" },
];
const STYLES = [...SIGNS.map((signs) => ({ ...signs, careful: false })), ...SIGNS.map((signs) => ({ ...signs, careful: true }))];

interface Letter { letter: string; look: string }
const letters = (list: readonly InlinePiece[]): Letter[] => list.flatMap((piece) => ("raw" in piece ? [{ letter: piece.raw, look: "raw" }]
  : [...piece.text].filter((letter) => letter.trim()).map((letter) => ({ letter, look: `${piece.marks.join()} ${piece.href ?? ""}` }))));
const reads = (markdown: string, wanted: readonly Letter[]): boolean => {
  const got = letters(parseInline(markdown));
  // A bare web address becomes a link of its own when it is read.
  return got.length === wanted.length && wanted.every((one, index) => one.letter === got[index]!.letter
    && (one.look === got[index]!.look || (one.look.endsWith(" ") && got[index]!.look.startsWith(one.look))));
};

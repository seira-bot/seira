/** A stretch of text with one format. */
export interface TextSpan { text: string; bold?: boolean; italic?: boolean; strike?: boolean; code?: boolean; link?: string }

type Mark = "link" | "strike" | "bold" | "italic";
// Outermost first where two marks cover the same text.
const MARKS: readonly Mark[] = ["link", "strike", "bold", "italic"];
const DELIMITER = { strike: "~~", bold: "**", italic: "_" } as const;

type Token =
  | { kind: "text" | "code"; source: string }
  | { kind: "open" | "close"; mark: Mark; source: string };

const WHITESPACE = /\s/;
const PUNCTUATION = /[\p{P}\p{S}]/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const REFERENCE = /^&(?:#\d{1,7}|#x[0-9a-f]{1,6}|[a-z0-9]{1,31});/i;
const REFERENCE_INSIDE = /&#?[a-z0-9]+;/i;
const blank = (char: string | undefined) => char === " " || char === "\t";
/** CommonMark: a delimiter beside such a character does not count as standing at the edge of a word. */
const inWord = (char: string | undefined) => char !== undefined && !WHITESPACE.test(char) && !PUNCTUATION.test(char);

function trimEnds(text: string, drop: (char: string) => boolean): [lead: string, body: string, trail: string] {
  let start = 0, end = text.length;
  while (start < end && drop(text[start]!)) start++;
  while (end > start && drop(text[end - 1]!)) end--;
  return [text.slice(0, start), text.slice(start, end), text.slice(end)];
}

export const sameFormat = (a: TextSpan, b: TextSpan) => !a.bold === !b.bold && !a.italic === !b.italic && !a.strike === !b.strike && !a.code === !b.code && a.link === b.link;

export function joinSpans(spans: readonly TextSpan[]): TextSpan[] {
  const out: TextSpan[] = [];
  let parts: string[] = [];
  const flush = () => { if (out.length) out[out.length - 1]!.text = parts.join(""); };
  for (const span of spans) {
    if (!span.text) continue;
    if (out.length && sameFormat(out[out.length - 1]!, span)) { parts.push(span.text); continue; }
    flush();
    out.push({ ...span });
    parts = [span.text];
  }
  flush();
  return out;
}

/** A code span whose fence is longer than any run of backticks inside. */
function codeSpan(text: string): string {
  let longest = 0;
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ")) ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

interface TextPlace { inLink: boolean; afterMark: boolean; beforeMark: boolean; dollars: boolean }

/** Where to put a backslash so that a web address stays plain text: the app links an address up to the next space, and shows
 * the backslashes and marks it takes in. Only the addresses that would take some in. */
function plainAddresses(text: string, place: TextPlace): Set<number> {
  return new Set([...text.matchAll(/(?:https?(?=:\/\/)|www(?=\.))[^\s<]*/gi)].flatMap((match) => {
    const [address] = match, end = match.index + address.length;
    const whole = escapeText(address, { ...place, inLink: true, afterMark: false, beforeMark: false }) === address && !/[[\]]/.test(address);
    if (whole && (end < text.length || !place.beforeMark)) return [];
    return [...address.matchAll(/https?(?=:\/\/)|www(?=\.)/gi)].map((start) => match.index + start.index + start[0].length);
  }));
}

/** Text that Markdown reads back as the same text. A backslash before a bracket opens math in the app, so brackets are
 * never escaped in pairs. */
function escapeText(text: string, place: TextPlace): string {
  const plain = place.inLink ? null : plainAddresses(text, place);
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!, previous = text[i - 1], next = text[i + 1];
    if (plain?.has(i)) { out += `\\${char}`; continue; }
    switch (char) {
      case "\\":
        if (next === undefined || "[]()\n".includes(next)) out += "&#92;";
        else out += PUNCTUATION.test(next) ? "\\\\" : "\\";
        break;
      case "`": out += "\\`"; break;
      case "*": out += (blank(previous) && (next === undefined ? !place.beforeMark : WHITESPACE.test(next))) ? "*" : "\\*"; break;
      case "_": {
        let start = i, end = i;
        while (text[start - 1] === "_") start--;
        while (text[end + 1] === "_") end++;
        const inside = text[start - 1] !== undefined && LETTER_OR_DIGIT.test(text[start - 1]!) && text[end + 1] !== undefined && LETTER_OR_DIGIT.test(text[end + 1]!);
        out += (inside ? "_" : "\\_").repeat(end - i + 1);
        i = end;
        break;
      }
      case "[": out += place.inLink ? "&#91;" : "\\["; break;
      case "]": out += place.inLink ? "&#93;" : "]"; break;
      case "<": out += next === undefined || /[a-z/!?]/i.test(next) ? "\\<" : "<"; break;
      case "&": out += REFERENCE.test(text.slice(i, i + 34)) ? "\\&" : "&"; break;
      case "~": out += previous === "~" || next === "~" || (previous === undefined && place.afterMark) || (next === undefined && place.beforeMark) ? "\\~" : "~"; break;
      case "$": out += place.dollars && (previous === "$" || next === undefined || !/\d/.test(next)) ? "\\$" : "$"; break;
      default: out += char;
    }
  }
  return out;
}

/** The start of a line that Markdown would read as a heading, a list, a quote, a rule or a table. */
function escapeLineStart(line: string): string {
  if (/^(?:#{1,6}(?:\s|$)|>|[-+*](?:\s|$)|=+$)/.test(line)) return `\\${line}`;
  const number = /^(\d{1,9})([.)](?:\s|$))/.exec(line);
  if (number) return `${number[1]}\\${line.slice(number[1]!.length)}`;
  return line.includes("-") && /^[|:\s-]+$/.test(line) ? line.replace("-", "\\-") : line;
}

function tokens(spans: readonly TextSpan[], out: Token[], done: ReadonlySet<Mark> = new Set()): void {
  for (let i = 0; i < spans.length;) {
    let mark: Mark | undefined, end = i + 1;
    for (const one of MARKS) {
      const value = spans[i]![one];
      if (!value || done.has(one)) continue;
      let to = i + 1;
      while (to < spans.length && spans[to]![one] === value) to++;
      if (!mark || to > end) { mark = one; end = to; }
    }
    if (!mark) {
      const { text, code } = spans[i]!;
      if (!code) out.push({ kind: "text", source: text });
      else text.split("\n").forEach((line, n) => {
        if (n) out.push({ kind: "text", source: "\n" });
        if (line) out.push(line.trim() ? { kind: "code", source: codeSpan(line) } : { kind: "text", source: line });
      });
      i++;
      continue;
    }
    // Emphasis can't start or end with whitespace, so whitespace at its edges goes outside.
    const group = spans.slice(i, end).map((span) => ({ ...span }));
    const lead: string[] = [], trail: string[] = [];
    let from = 0, to = group.length;
    while (from < to) {
      const [space, body] = trimEnds(group[from]!.text, (char) => WHITESPACE.test(char));
      lead.push(space);
      if (body) { group[from]!.text = group[from]!.text.slice(space.length); break; }
      from++;
    }
    while (to > from) {
      const [, body, space] = trimEnds(group[to - 1]!.text, (char) => WHITESPACE.test(char));
      if (body) { trail.push(space); group[to - 1]!.text = group[to - 1]!.text.slice(0, group[to - 1]!.text.length - space.length); break; }
      trail.push(group[to - 1]!.text);
      to--;
    }
    if (lead.some(Boolean)) out.push({ kind: "text", source: lead.join("") });
    if (from < to) {
      const link = spans[i]!.link;
      out.push({ kind: "open", mark, source: mark === "link" ? "[" : DELIMITER[mark] });
      tokens(group.slice(from, to), out, new Set([...done, mark]));
      out.push({ kind: "close", mark, source: mark === "link" ? `](${link!})` : DELIMITER[mark] });
    }
    if (trail.some(Boolean)) out.push({ kind: "text", source: trail.reverse().join("") });
    i = end;
  }
}

const reference = (char: string) => `&#${char.codePointAt(0)};`;
const lastCharacter = (text: string) => { const code = text.charCodeAt(text.length - 1); return code >= 0xdc00 && code <= 0xdfff ? text.slice(-2) : text.slice(-1); };

/** A delimiter inside a word works only where its inner side is a letter too, and `_` never does. The letter outside it
 * then becomes a character reference, which ends in punctuation and reads back as the letter. */
function settleDelimiters(list: Token[]): void {
  const isMark = (token: Token | undefined, kind: "open" | "close") => token?.kind === kind && token.mark !== "link";
  for (let i = list.length - 1; i > 0; i--) {
    const token = list[i]!, before = list[i - 1]!;
    if (!isMark(token, "open") || before.kind !== "text" || !inWord(before.source.at(-1))) continue;
    if (token.source !== "_" && inWord(list[i + 1]?.source[0])) continue;
    const last = lastCharacter(before.source);
    before.source = before.source.slice(0, -last.length) + reference(last);
  }
  for (let i = 0; i < list.length - 1; i++) {
    const token = list[i]!, after = list[i + 1]!;
    if (!isMark(token, "close") || after.kind !== "text" || !inWord(after.source[0])) continue;
    if (token.source !== "_" && inWord(list[i - 1]?.source.at(-1))) continue;
    const first = String.fromCodePoint(after.source.codePointAt(0)!);
    after.source = reference(first) + after.source.slice(first.length);
  }
}

function paragraph(spans: readonly TextSpan[], dollars: boolean): string {
  const raw: Token[] = [];
  tokens(spans, raw);
  const list: Token[] = [];
  for (const token of raw) {
    const last = list.at(-1);
    if (token.kind === "text" && last?.kind === "text") last.source += token.source;
    else if (token.source) list.push({ ...token });
  }
  let links = 0;
  list.forEach((token, i) => {
    if (token.kind === "open" && token.mark === "link") links++;
    if (token.kind === "close" && token.mark === "link") links--;
    if (token.kind !== "text") return;
    const next = list[i + 1];
    token.source = escapeText(token.source, { inLink: links > 0, afterMark: i > 0, beforeMark: next !== undefined, dollars });
    if (next?.kind === "open" && next.mark === "link" && token.source.endsWith("!")) token.source = `${token.source.slice(0, -1)}\\!`;
  });
  settleDelimiters(list);
  return list.map((token) => token.source).join("").split("\n").map((line) => escapeLineStart(trimEnds(line, blank)[1])).join("\n");
}

const ADDRESS = /(?<![a-z\d])https?:\/\/[\w.~:/?#@!&'*+,;=%-]+/gi;
/** Turns a web address in plain text into a link where its own signs have to be escaped, since the app can't link it then. */
function linkAddresses(spans: readonly TextSpan[]): TextSpan[] {
  return spans.flatMap((span, i) => {
    if (span.link || span.code) return [span];
    const out: TextSpan[] = [];
    let from = 0;
    for (const match of span.text.matchAll(ADDRESS)) {
      const after = span.text[match.index + match[0].length] ?? spans[i + 1]?.text[0];
      const address = match[0].slice(0, trimEnds(match[0], (char) => "?!.,:;*_~'".includes(char))[1].length);
      if ((after !== undefined && !/[\s)>"”’]/.test(after)) || REFERENCE_INSIDE.test(address) || !/[*_~]/.test(address)) continue;
      if (escapeText(address, { inLink: false, afterMark: false, beforeMark: false, dollars: false }) === address) continue;
      out.push({ ...span, text: span.text.slice(from, match.index) }, { ...span, text: address, link: address });
      from = match.index + address.length;
    }
    return [...out, { ...span, text: span.text.slice(from) }];
  });
}

const BARE_ADDRESS = /^https?:\/\/[a-z\d-]+(?:\.[a-z\d-]+)+(?:[/?#=.%+-]|[a-z\d]|(?<=[a-z\d])_(?=[a-z\d]))*$/i;
/** An address that is its own text needs no brackets where it stands alone: the app links it as it is. */
function bareAddresses(spans: readonly TextSpan[]): TextSpan[] {
  return spans.map((span, i) => {
    const alone = /(?:^|\s)$/.test(spans[i - 1]?.text ?? "") && /^(?:\s|$)/.test(spans[i + 1]?.text ?? "");
    const plain = !span.bold && !span.italic && !span.strike && !span.code;
    return alone && plain && span.link === span.text && BARE_ADDRESS.test(span.text) && /[a-z\d/]$/i.test(span.text) ? { text: span.text } : span;
  });
}

/** Formatted text as the inline Markdown of a document block. Text that looks like Markdown is escaped where it has to
 * be. Emphasis can't cross an empty line, so it closes before one and opens again after it. */
export function inlineMarkdown(input: readonly TextSpan[]): string {
  const paragraphs: TextSpan[][] = [[]];
  let line: TextSpan[] = [];
  let gap = "";
  const endLine = (last: boolean) => {
    const empty = line.every((span) => !span.text.trim());
    if (empty && !last) gap += "\n";
    else if (!empty) {
      const current = paragraphs.at(-1)!;
      if (current.length && gap.length > 1) paragraphs.push([...line]);
      else {
        if (current.length) current.push({ ...(sameFormat(current.at(-1)!, line[0]!) ? line[0]! : {}), text: "\n" });
        current.push(...line);
      }
      gap = "\n";
    }
    line = [];
  };
  let dollars = 0;
  for (const span of joinSpans(bareAddresses(joinSpans(linkAddresses(joinSpans(input)))))) {
    if (!span.code) for (const char of span.text) if (char === "$") dollars++;
    span.text.split("\n").forEach((text, n) => {
      if (n) endLine(false);
      if (text) line.push({ ...span, text });
    });
  }
  endLine(true);
  return paragraphs.map((spans) => paragraph(joinSpans(spans), dollars > 1)).join("\n\n");
}

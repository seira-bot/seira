import { isMacPlatform, shortcutLetter } from "@/lib/keyboard-shortcuts";

type InlineFormat = "bold" | "italic" | "code";
export type ComposerFormat = InlineFormat | "codeBlock" | "quote" | "list" | "link";

/** The toolbar's buttons, in order. */
export const COMPOSER_FORMATS: readonly ComposerFormat[] = ["bold", "italic", "code", "codeBlock", "quote", "list", "link"];

export interface ComposerFormatEdit {
  text: string;
  start: number;
  end: number;
}

interface KeyLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

const MARK: Record<InlineFormat, string> = { bold: "**", italic: "_", code: "`" };
/** Not the underscores inside a word, such as snake_case. */
const ITALIC_MARK = /(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/u;
const LETTER: Record<InlineFormat, string> = { bold: "B", italic: "I", code: "E" };
const KEYS: Record<string, InlineFormat> = { b: "bold", i: "italic", e: "code" };

const inline = (format: ComposerFormat): format is InlineFormat => format in MARK;

/** The shortcut of a format as the person reads it and as `aria-keyshortcuts` takes it, if it has one. */
export function composerFormatKeys(format: ComposerFormat, mac: boolean): { label: string; aria: string } | null {
  if (!inline(format)) return null;
  const letter = LETTER[format];
  return mac ? { label: `⌘+${letter}`, aria: `Meta+${letter}` } : { label: `Ctrl+${letter}`, aria: `Control+${letter}` };
}

export function composerFormatFor(event: KeyLike, mac: boolean): ComposerFormat | null {
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod || event.shiftKey || event.altKey) return null;
  return KEYS[shortcutLetter(event)] ?? null;
}

/** Adds the Markdown of `format` to the selection, or removes it when the selection already has it. */
export function applyComposerFormat(text: string, start: number, end: number, format: ComposerFormat): ComposerFormatEdit {
  const from = Math.min(start, end);
  const to = Math.max(start, end);
  if (inline(format)) return toggleMark(text, from, to, MARK[format]);
  if (format === "codeBlock") return toggleCodeBlock(text, from, to);
  if (format === "link") return toggleLink(text, from, to);
  return toggleLinePrefix(text, from, to, format);
}

function toggleMark(text: string, from: number, to: number, mark: string): ComposerFormatEdit {
  const selected = text.slice(from, to);
  const trimmed = selected.trim();
  if (!trimmed) {
    if (from === to && text.slice(Math.max(0, from - mark.length), from) === mark && text.startsWith(mark, to)) {
      return { text: text.slice(0, from - mark.length) + text.slice(to + mark.length), start: from - mark.length, end: from - mark.length };
    }
    // At the end of what was typed between the marks: go on after them, without the format.
    const before = text.slice(text.lastIndexOf("\n", from - 1) + 1, from);
    if (from === to && text.startsWith(mark, to) && before.split(mark === "_" ? ITALIC_MARK : mark).length % 2 === 0) return { text, start: to + mark.length, end: to + mark.length };
    return {
      text: text.slice(0, to) + mark + mark + text.slice(to),
      start: to + mark.length,
      end: to + mark.length,
    };
  }
  const innerFrom = from + selected.indexOf(trimmed);
  const innerTo = innerFrom + trimmed.length;
  if (text.slice(innerFrom - mark.length, innerFrom) === mark && text.startsWith(mark, innerTo)) {
    return {
      text: text.slice(0, innerFrom - mark.length) + trimmed + text.slice(innerTo + mark.length),
      start: innerFrom - mark.length,
      end: innerTo - mark.length,
    };
  }
  if (trimmed.length >= mark.length * 2 && trimmed.startsWith(mark) && trimmed.endsWith(mark)) {
    const bare = trimmed.slice(mark.length, trimmed.length - mark.length);
    return {
      text: text.slice(0, innerFrom) + bare + text.slice(innerTo),
      start: innerFrom,
      end: innerFrom + bare.length,
    };
  }
  return {
    text: text.slice(0, innerFrom) + mark + trimmed + mark + text.slice(innerTo),
    start: innerFrom + mark.length,
    end: innerTo + mark.length,
  };
}

interface Line {
  start: number;
  end: number;
  text: string;
}

function linesOf(text: string): Line[] {
  let start = 0;
  return text.split("\n").map((line) => {
    const at = { start, end: start + line.length, text: line };
    start = at.end + 1;
    return at;
  });
}

const FENCE = /^ {0,3}(`{3,})([^`]*)$/;

/** The closed code block that holds the whole selection. */
function codeBlockAround(text: string, from: number, to: number): { open: Line; close: Line } | null {
  let open: { line: Line; ticks: number } | null = null;
  for (const line of linesOf(text)) {
    const fence = FENCE.exec(line.text);
    if (!fence) continue;
    if (!open) open = { line, ticks: fence[1]!.length };
    else if (!fence[2]!.trim() && fence[1]!.length >= open.ticks) {
      if (open.line.start <= from && to <= line.end) return { open: open.line, close: line };
      open = null;
    }
  }
  return null;
}

function toggleCodeBlock(text: string, from: number, to: number): ComposerFormatEdit {
  const block = codeBlockAround(text, from, to);
  if (block) {
    const { open, close } = block;
    const bodyStart = open.end + 1;
    const empty = bodyStart === close.start;
    const body = empty ? "" : text.slice(bodyStart, close.start - 1);
    const after = empty && close.end < text.length ? close.end + 1 : close.end;
    const place = (at: number) => open.start + Math.min(Math.max(at - bodyStart, 0), body.length);
    return { text: text.slice(0, open.start) + body + text.slice(after), start: place(from), end: place(to) };
  }
  const selected = text.slice(from, to);
  const blank = !selected.trim();
  const lead = blank ? selected.length : /^(?:[^\S\n]*\n)*/.exec(selected)![0].length;
  let bodyFrom = from + lead;
  const bodyTo = blank ? bodyFrom : from + selected.trimEnd().length;
  const lineStart = text.lastIndexOf("\n", bodyFrom - 1) + 1;
  if (!blank && !text.slice(lineStart, bodyFrom).trim()) bodyFrom = lineStart;
  const body = text.slice(bodyFrom, bodyTo);
  const ticks = Math.max(2, ...[...body.matchAll(/`+/g)].map((run) => run[0].length)) + 1;
  const fence = "`".repeat(ticks);
  const before = text.slice(0, bodyFrom);
  const after = text.slice(bodyTo);
  const opening = `${before && !before.endsWith("\n") ? "\n" : ""}${fence}\n`;
  const start = before.length + opening.length;
  return {
    text: `${before}${opening}${body}\n${fence}${after && !after.startsWith("\n") ? "\n" : ""}${after}`,
    start,
    end: start + body.length,
  };
}

const LIST_LINE = /^((?: {0,3}> ?)*\s*)([-*+] )?/;

function toggleLinePrefix(text: string, from: number, to: number, format: "quote" | "list"): ComposerFormatEdit {
  const last = to > from && text[to - 1] === "\n" ? to - 1 : to;
  const lines = linesOf(text);
  const touched = lines.filter((line) => line.end >= from && line.start <= last);
  const only = touched.length === 1;
  const marked = touched.map((line) => {
    const list = LIST_LINE.exec(line.text)!;
    return format === "quote"
      ? { line, at: 0, length: /^ {0,3}> ?/.exec(line.text)?.[0].length ?? 0, prefix: "> ", skip: false }
      : { line, at: list[1]!.length, length: list[2]?.length ?? 0, prefix: "- ", skip: !only && !line.text.slice(list[1]!.length) };
  });
  const remove = marked.every((mark) => mark.skip || mark.length > 0) && marked.some((mark) => !mark.skip);
  const edits = marked.filter((mark) => !mark.skip && (remove || format === "quote" || mark.length === 0));
  const move = (at: number) => edits.reduce((moved, { line, at: column, length, prefix }) => {
    const mark = line.start + column;
    if (at < mark) return moved;
    return remove ? moved - Math.min(length, at - mark) : moved + prefix.length;
  }, at);
  const next = edits.reduceRight((result, { line, at, length, prefix }) => {
    const mark = line.start + at;
    return remove ? result.slice(0, mark) + result.slice(mark + length) : result.slice(0, mark) + prefix + result.slice(mark);
  }, text);
  return { text: next, start: move(from), end: move(to) };
}

const LINK = /(?<!!)\[((?:[^[\]]|\[[^[\]]*\])*)\]\(((?:[^()\s]|\([^()\s]*\))*)\)/g;

function toggleLink(text: string, from: number, to: number): ComposerFormatEdit {
  for (const match of text.matchAll(LINK)) {
    const start = match.index;
    const end = start + match[0].length;
    if (from === to ? from <= start || to >= end : from < start || to > end) continue;
    const kept = match[1] || match[2]!;
    return { text: text.slice(0, start) + kept + text.slice(end), start, end: start + kept.length };
  }
  const selected = text.slice(from, to);
  const trimmed = selected.trim();
  const innerFrom = trimmed ? from + selected.indexOf(trimmed) : to;
  const innerTo = innerFrom + trimmed.length;
  const address = /^https?:\/\/\S+$/i.test(trimmed);
  const caret = address || !trimmed ? innerFrom + 1 : innerTo + 3;
  return {
    text: `${text.slice(0, innerFrom)}${address ? `[](${trimmed})` : `[${trimmed}]()`}${text.slice(innerTo)}`,
    start: caret,
    end: caret,
  };
}

interface ComposerKeyEvent {
  nativeEvent: KeyLike;
  currentTarget: HTMLTextAreaElement;
  preventDefault(): void;
}

type CommitFormat = (edit: ComposerFormatEdit) => void;

/** Applies `format` at the message box's selection, then puts the focus and the new selection back in the box. */
export function formatMessageBox(input: HTMLTextAreaElement, text: string, format: ComposerFormat, commit: CommitFormat): void {
  const edit = applyComposerFormat(text, input.selectionStart, input.selectionEnd, format);
  commit(edit);
  requestAnimationFrame(() => {
    input.focus();
    input.setSelectionRange(edit.start, edit.end);
  });
}

/** Runs a format shortcut on the message box. Returns true when the key was one, so the caller stops there. */
export function runComposerFormat(e: ComposerKeyEvent, text: string, commit: CommitFormat): boolean {
  const format = composerFormatFor(e.nativeEvent, isMacPlatform());
  if (!format) return false;
  e.preventDefault();
  formatMessageBox(e.currentTarget, text, format, commit);
  return true;
}

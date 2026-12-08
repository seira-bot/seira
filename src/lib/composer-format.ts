import { isMacPlatform, shortcutLetter } from "@/lib/keyboard-shortcuts";

export type ComposerFormat = "bold" | "italic" | "code";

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

const MARK: Record<ComposerFormat, string> = { bold: "**", italic: "_", code: "`" };
const KEYS: Record<string, ComposerFormat> = { b: "bold", i: "italic", e: "code" };

export function composerFormatFor(event: KeyLike, mac: boolean): ComposerFormat | null {
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod || event.shiftKey || event.altKey) return null;
  return KEYS[shortcutLetter(event)] ?? null;
}

/** Wraps the selection in the mark of `format`, or removes the mark when the selection already has it. */
export function applyComposerFormat(text: string, start: number, end: number, format: ComposerFormat): ComposerFormatEdit {
  const mark = MARK[format];
  const from = Math.min(start, end);
  const to = Math.max(start, end);
  const selected = text.slice(from, to);
  const trimmed = selected.trim();
  if (!trimmed) {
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

interface ComposerKeyEvent {
  nativeEvent: KeyLike;
  currentTarget: HTMLTextAreaElement;
  preventDefault(): void;
}

/** Runs a format shortcut on the message box. Returns true when the key was one, so the caller stops there. */
export function runComposerFormat(e: ComposerKeyEvent, text: string, commit: (edit: ComposerFormatEdit) => void): boolean {
  const format = composerFormatFor(e.nativeEvent, isMacPlatform());
  if (!format) return false;
  e.preventDefault();
  const input = e.currentTarget;
  const edit = applyComposerFormat(text, input.selectionStart, input.selectionEnd, format);
  commit(edit);
  requestAnimationFrame(() => {
    input.focus();
    input.setSelectionRange(edit.start, edit.end);
  });
  return true;
}

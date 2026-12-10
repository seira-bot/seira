// The volatile half of a bot's instructions rides in a new session's first
// user message (prompt-split.ts volatileNote, launch form) so the system
// prompt file stays the same for every session of the bot, and in a warm
// session's next message when it changed: in one piece, or in named parts of
// which a later note repeats only those that changed. Fakes fold it back into
// "the system prompt" they record and drop it from "the prompt", so a test
// reads both as the model receives them.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const LAUNCH_NOTE = /^<system-reminder>\nThis part of your instructions changes from turn to turn, so it arrives here instead of in the system prompt\. It replaces any earlier copy:\n\n([\s\S]*?)\n<\/system-reminder>(?:\n\n)?/;
const CHANGED_NOTE = /^<system-reminder>\nThis part of your instructions changed since this session started\. It replaces the earlier copy:\n\n([\s\S]*?)\n<\/system-reminder>(?:\n\n)?/;
const PARTS_LAUNCH_NOTE = /^<system-reminder>\nThis part of your instructions changes from turn to turn, so it arrives here instead of in the system prompt\. It replaces any earlier copy\. It comes in named parts[^\n]*\n\n([\s\S]*?)\n<\/system-reminder>(?:\n\n)?/;
const PARTS_CHANGED_NOTE = /^<system-reminder>\nThese parts of your instructions changed since you last got them\.[^\n]*\n\n([\s\S]*?)\n<\/system-reminder>(?:\n\n)?/;
const CLEARED_NOTE = /^<system-reminder>\n(The notes that were in your instructions when this session started have been cleared\.)\n<\/system-reminder>(?:\n\n)?/;
const PART_START = /\n\n(?=\[[^\]\n]+\](?:\n| No longer applies\.))/;

function splitNote<T>(pattern: RegExp, prompt: T): { note: string | null; prompt: T } {
  const message = (prompt as { message?: { content?: unknown } } | null)?.message;
  const content = message?.content;
  const strip = (text: string) => {
    const match = pattern.exec(text);
    return match ? { note: match[1]!, text: text.slice(match[0].length) } : null;
  };
  if (typeof content === "string") {
    const split = strip(content);
    if (split) return { note: split.note, prompt: { ...prompt, message: { ...message, content: split.text } } as T };
  } else if (Array.isArray(content)) {
    const at = content.findIndex((block: { type?: unknown; text?: unknown }) => block?.type === "text" && typeof block.text === "string");
    const split = at >= 0 ? strip(String(content[at].text)) : null;
    if (split) {
      const next = content.map((block, i) => (i === at ? { ...block, text: split.text } : block)).filter((_block, i) => i !== at || split.text);
      return { note: split.note, prompt: { ...prompt, message: { ...message, content: next } } as T };
    }
  }
  return { note: null, prompt };
}

/** Named parts as `[Label]` blocks; a `[Label] No longer applies.` block maps to null. */
function parts(body: string): Array<[string, string | null]> {
  return `\n\n${body}`.split(PART_START).slice(1).flatMap((block): Array<[string, string | null]> => {
    const named = /^\[([^\]\n]+)\](?:\n([\s\S]*)| No longer applies\.)$/.exec(block);
    return named ? [[named[1]!, named[2] ?? null]] : [];
  });
}
const joined = (named: ReadonlyArray<[string, string | null]>) => named.flatMap(([, text]) => (text === null ? [] : [text])).join("\n\n");

/** A new session's first copy, in one piece or named parts (as the text the model reads). */
export function splitLaunchNote<T>(prompt: T): { note: string | null; prompt: T } {
  const whole = splitNote(LAUNCH_NOTE, prompt);
  if (whole.note !== null) return whole;
  const named = splitNote(PARTS_LAUNCH_NOTE, prompt);
  return named.note === null ? named : { note: joined(parts(named.note)), prompt: named.prompt };
}

/** A warm session's changed copy in one piece. */
export function splitChangedNote<T>(prompt: T): { note: string | null; prompt: T } {
  return splitNote(CHANGED_NOTE, prompt);
}

/** What this process's session holds of the volatile half: one piece, or named parts in order. */
type HeldNotes = { whole: string | null; parts: Array<[string, string]> };
let held: HeldNotes = { whole: null, parts: [] };
let heldFile: string | null = null;

/** Keeps what the session holds in `file` too, read back now, as the real CLI keeps it in a resumed session's transcript. */
export function keepVolatileNotesIn(file: string): void {
  heldFile = file;
  try { held = JSON.parse(readFileSync(file, "utf8")) as HeldNotes; } catch { held = { whole: null, parts: [] }; }
}

const heldText = (): string | null => held.whole ?? (held.parts.length ? held.parts.map(([, text]) => text).join("\n\n") : null);

/** Takes the volatile note out of `prompt`, folds it into what the session holds, and returns that whole (null: nothing
 * held). Folding the same prompt twice changes nothing. */
export function foldVolatileNote<T>(prompt: T): { prompt: T; text: string | null } {
  const steps: Array<[RegExp, (body: string) => HeldNotes]> = [
    [LAUNCH_NOTE, (body) => ({ whole: body, parts: [] })],
    [CHANGED_NOTE, (body) => ({ whole: body, parts: [] })],
    [PARTS_LAUNCH_NOTE, (body) => ({ whole: null, parts: parts(body).flatMap(([label, text]): Array<[string, string]> => (text === null ? [] : [[label, text]])) })],
    [PARTS_CHANGED_NOTE, (body) => {
      const next = new Map(held.parts);
      for (const [label, text] of parts(body)) {
        if (text === null) next.delete(label);
        else next.set(label, text);
      }
      return { whole: null, parts: [...next] };
    }],
    [CLEARED_NOTE, () => ({ whole: null, parts: [] })],
  ];
  for (const [pattern, fold] of steps) {
    const split = splitNote(pattern, prompt);
    if (split.note === null) continue;
    held = fold(split.note);
    if (heldFile) {
      mkdirSync(dirname(heldFile), { recursive: true });
      writeFileSync(heldFile, JSON.stringify(held));
    }
    return { prompt: split.prompt, text: heldText() };
  }
  return { prompt, text: heldText() };
}

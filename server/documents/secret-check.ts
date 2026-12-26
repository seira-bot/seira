// What in a document looks like a password or a key, before its text goes to guests.
import type { DocumentBlock } from "../../shared/document.ts";
import { findSecrets, waysToRead, type ShownPart, type ShownText } from "../pages/copy-secrets.ts";
import { readDocument } from "../pages/document-texts.ts";

export interface SecretCheck {
  title: string;
  blocks: readonly DocumentBlock[];
  /** The ids of the blocks to look in, and null for the title. The rest is read with them: a secret can run over blocks. */
  where: ReadonlyArray<string | null>;
  /** What guests know already is never a finding. */
  known: GuestsKnow;
  /** Only compares these with `known`, and looks for nothing. */
  compare?: readonly SecretFinding[];
}
/** A document as guests saw it, with what they wrote in it since. */
export interface GuestsKnow { title: string; blocks: readonly DocumentBlock[] }
export interface SecretCheckReply {
  found: SecretFinding[];
  /** Every way to read the texts in `where`. */
  texts: SecretFinding[];
}
/** `text` is exactly as the document has it. `block` is null for the title. */
export interface SecretFinding { block: string | null; text: string }

/** Formatting that takes longer to read is looked at as it was typed only. */
const PARSE_MS = 4_000;
/** How much of what guests know is compared at most, about a second of work. */
const COMPARE_STEPS = 30_000_000;

/** The texts of a block as they go to guests, formatting and all. */
export const typedTexts = (block: DocumentBlock): string[] => [block.text, block.language, ...(block.rows ?? []).flat()].filter((text) => text !== undefined);

function typedParts(block: DocumentBlock): ShownPart[] {
  const alone = [block.text, block.language].flatMap((text) => (text === undefined ? [] : [{ text }]));
  return block.rows ? [...alone, block.rows.map((row) => row.map((text, col) => ({ text, col })))] : alone;
}

const WORDS = /[\p{L}\p{N}]+/gu, WORD = /[\p{L}\p{N}]/u;
/** Tells whether `all` shows a text, and not only as a part of a longer word or number.
 * Security: guests choose most of `all`, so the work has a limit. What is not decided by then counts as not shown. */
export function shownIn(all: string, steps = COMPARE_STEPS): (text: string) => boolean {
  const places = new Map<string, number[]>();
  for (const { 0: word, index } of all.matchAll(WORDS)) {
    const known = places.get(word);
    if (known) known.push(index);
    else places.set(word, [index]);
  }
  return (text) => {
    // Every word of the text must stand in `all` as a whole word, so only the places of its rarest one are looked at.
    let rarest: { places: readonly number[]; offset: number } | undefined;
    for (const { 0: word, index } of text.matchAll(WORDS)) {
      const at = places.get(word);
      if (!at) return false;
      if (!rarest || at.length < rarest.places.length) rarest = { places: at, offset: index };
    }
    if (!rarest) return (steps -= 1 + all.length / 32) >= 0 && all.includes(text);
    const cost = 1 + text.length / 32;
    for (const place of rarest.places) {
      if ((steps -= cost) < 0) return false;
      const at = place - rarest.offset, end = at + text.length;
      if (at < 0 || !all.startsWith(text, at)) continue;
      if (!(WORD.test(text[0]!) && WORD.test(all[at - 1] ?? "")) && !(WORD.test(text.at(-1)!) && WORD.test(all[end] ?? ""))) return true;
    }
    return false;
  };
}

/** All that guests know, in every way to read it. Security: they wrote much of it, so what takes too long to read is
 * left out, and counts as not known. */
function readKnown(known: GuestsKnow): string {
  const texts = new Set([known.title, ...known.blocks.flatMap(typedTexts)]), end = performance.now() + PARSE_MS;
  for (const part of readDocument(known.blocks, PARSE_MS / 2)) for (const one of "text" in part ? [part] : part.flat()) {
    if (performance.now() > end) return [...texts].join("\n\u0000\n");
    for (const text of waysToRead(one)) texts.add(text);
  }
  return [...texts].join("\n\u0000\n");
}

/** Security: guests get the text as it was typed, and read it with its formatting. So both are looked at. */
export function checkSecrets({ title, blocks, where, known, compare }: SecretCheck): SecretCheckReply {
  if (compare) return { found: unknown(compare, known), texts: [] };
  const looked = new Set(where), shown = readDocument(blocks, PARSE_MS);
  const found: SecretFinding[] = [], texts: SecretFinding[] = [];
  for (const partsOf of [(_: DocumentBlock, index: number): ShownPart[] => [shown[index]!], typedParts]) {
    const owner = new Map<ShownText, string | null>();
    const own = (parts: ShownPart[], block: string | null) => {
      for (const part of parts) for (const one of "text" in part ? [part] : part.flat()) owner.set(one, block);
      return parts;
    };
    const parts = [...own([{ text: title }], null), ...blocks.flatMap((block, index) => own(partsOf(block, index), block.id))];
    for (const { one, found: text } of findSecrets(parts)) if (looked.has(owner.get(one)!)) found.push({ block: owner.get(one)!, text });
    for (const [one, block] of owner) if (looked.has(block)) texts.push(...waysToRead(one).map((text) => ({ block, text })));
  }
  return { found: unknown(found, known), texts };
}

/** Each finding once, without the texts that guests know. */
function unknown(found: readonly SecretFinding[], known: GuestsKnow): SecretFinding[] {
  if (found.length === 0) return [];
  const isShown = shownIn(readKnown(known)), isNew = new Map<string, boolean>();
  for (const { text } of found) if (!isNew.has(text)) isNew.set(text, !isShown(text));
  return once(found).filter(({ text }) => isNew.get(text));
}
export const once = (found: readonly SecretFinding[]): SecretFinding[] => [...new Map(found.map((one) => [JSON.stringify([one.block, one.text]), one])).values()];

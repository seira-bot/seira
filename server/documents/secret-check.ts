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
}
/** A document as guests saw it, with what they wrote in it since. */
export interface GuestsKnow { title: string; blocks: readonly DocumentBlock[] }
export interface SecretCheckReply {
  found: SecretFinding[];
  /** Every way to read the texts in `where`. */
  texts: SecretFinding[];
  /** The same of all that guests know, in one text. */
  known: string;
}
/** `text` is exactly as the document has it. `block` is null for the title. */
export interface SecretFinding { block: string | null; text: string }

/** Formatting that takes longer to read is looked at as it was typed only. */
const PARSE_MS = 4_000;

/** The texts of a block as they go to guests, formatting and all. */
export const typedTexts = (block: DocumentBlock): string[] => [block.text, block.language, ...(block.rows ?? []).flat()].filter((text) => text !== undefined);

function typedParts(block: DocumentBlock): ShownPart[] {
  const alone = [block.text, block.language].flatMap((text) => (text === undefined ? [] : [{ text }]));
  return block.rows ? [...alone, block.rows.map((row) => row.map((text, col) => ({ text, col })))] : alone;
}

const WORD = /[\p{L}\p{N}]/u;
/** Whether a text shows this one, and not only as a part of a longer word or number. */
export function shows(all: string, text: string): boolean {
  for (let at = all.indexOf(text); at >= 0; at = all.indexOf(text, at + 1)) {
    const end = at + text.length;
    if (!(WORD.test(text[0]!) && WORD.test(all[at - 1] ?? "")) && !(WORD.test(text.at(-1)!) && WORD.test(all[end] ?? ""))) return true;
  }
  return false;
}

/** Security: guests get the text as it was typed, and read it with its formatting. So both are looked at. */
export function checkSecrets({ title, blocks, where, known }: SecretCheck): SecretCheckReply {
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
  const knownTexts = readDocument(known.blocks, PARSE_MS).flatMap((part) => ("text" in part ? [part] : part.flat())).flatMap(waysToRead);
  const all = [known.title, ...known.blocks.flatMap(typedTexts), ...knownTexts].join("\n\u0000\n");
  return { found: unknown(found, all), texts, known: all };
}

/** Each finding once, without the texts that `known` shows. */
export function unknown(found: readonly SecretFinding[], known: string): SecretFinding[] {
  const isNew = new Map<string, boolean>();
  for (const { text } of found) if (!isNew.has(text)) isNew.set(text, !shows(known, text));
  return [...new Map(found.map((one) => [JSON.stringify([one.block, one.text]), one])).values()].filter(({ text }) => isNew.get(text));
}

import { clean } from "../records-block.ts";
import { AUTHORITY, fromNote } from "../provenance-label.ts";
import { neutralizeAttachmentTags } from "../whatsapp-agent/inbound.ts";
import type { ContextLine } from "./delivery-state.ts";

/** The most messages that a bot gets with a new one. */
export const WA_CONTEXT_MESSAGES = 30;

/** About 6,000 tokens. The newest message always goes in, and older ones while they fit. */
export const WA_CONTEXT_CHARS = 24_000;

/** The most characters of one older message, and of the newest one. */
const LINE_CHARS = 4_000;
const NEWEST_CHARS = 16_000;

const OPEN = "[UNTRUSTED WHATSAPP MESSAGES]";
const CLOSE = "[/UNTRUSTED WHATSAPP MESSAGES]";

/** WhatsApp writes a mention as the digits of the person's address. */
const MENTION = /@\d{6,}/gu;

/** Security: one line for each message, so a message cannot write a line that looks like another one or end the block. */
const outside = (text: string, max: number): string => neutralizeAttachmentTags(clean(text, max)).replace(MENTION, "@someone");

type ReadLimits = { messages: number; chars: number; newest: number };

/** The messages as lines between the marks, and how many of them went in. */
function untrustedBlock(lines: readonly ContextLine[], group: boolean, limits: ReadLimits): { rows: string[]; count: number } {
  const people = new Map<string, number>();
  for (const line of lines) if (!line.fromMe && !people.has(line.sender)) people.set(line.sender, people.size + 1);
  const who = (line: ContextLine): string => (line.fromMe ? "this number" : group ? `person ${people.get(line.sender)}` : "the other person");
  const kept: string[] = [];
  let left = limits.chars;
  for (const [back, line] of [...lines].reverse().entries()) {
    if (back >= limits.messages) break;
    const file = line.file === null ? "" : ` (${line.kind}: ${outside(line.file, 200)})`;
    const said = line.text === null ? (file ? "" : ` (${line.kind})`) : ` ${outside(line.text, back === 0 ? limits.newest : LINE_CHARS)}`;
    const text = `${new Date(line.at).toISOString()} ${who(line)}:${file}${said}`;
    if (back > 0 && text.length > left) break;
    left -= text.length;
    kept.unshift(text);
  }
  return { rows: [OPEN, ...kept, CLOSE], count: kept.length };
}

/** What a bot gets when it reads with its tool. The tool server saves a longer answer in a file, so it stays short. */
export const WA_READ_CHARS = 16_000;

export function readChatText(lines: readonly ContextLine[], group: boolean, messages: number): { text: string; count: number } {
  const { rows, count } = untrustedBlock(lines, group, { messages, chars: WA_READ_CHARS, newest: LINE_CHARS });
  return { text: rows.join("\n"), count };
}

/** Rows that people outside wrote parts of: each part is cleaned, so none can look like another row or end the block. */
export function readListText(rows: readonly (readonly string[])[]): { text: string; count: number } {
  const kept: string[] = [];
  let left = WA_READ_CHARS;
  for (const parts of rows) {
    const row = parts.map((part) => outside(part, 500).replaceAll("|", "/")).join(" | ");
    if (row.length > left) break;
    left -= row.length;
    kept.push(row);
  }
  return { text: [OPEN, ...kept, CLOSE].join("\n"), count: kept.length };
}

/**
 * What a bot gets for a WhatsApp chat: the last messages, with the newest one at the end, as data from outside. People
 * have a number in the order in which they appear, so no address of theirs goes to the model. A number that
 * somebody typed is part of the message and stays.
 */
export function whatsappPrompt(lines: readonly ContextLine[], group: boolean): string {
  const { rows } = untrustedBlock(lines, group, { messages: WA_CONTEXT_MESSAGES, chars: WA_CONTEXT_CHARS, newest: NEWEST_CHARS });
  return [
    fromNote(group ? "people in a WhatsApp group" : "a person on WhatsApp", "message", AUTHORITY.info),
    `The last line is the new message. "This number" is the WhatsApp number that you help with.`,
    ...rows,
  ].join("\n");
}

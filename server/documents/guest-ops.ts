import { blockMarkdown, DOCUMENT_LIMITS as L, type DocumentBlock, type DocumentBlockContent } from "../../shared/document.ts";
import { markdownReadings, shownAsWritten, type MarkdownNode } from "../../shared/document-inline.ts";
import { applyDocumentOps, type ApplyResult, type Refusal } from "./ops.ts";

type Rule = Pick<Refusal, "code" | "message">;

const PICTURE: Rule = { code: "guest_picture", message: "Guests can't add or change pictures." };
const LINK: Rule = { code: "guest_link", message: "A link goes to a web or mail address." };
const HTML: Rule = { code: "guest_html", message: "Guests can't write HTML tags." };
const MANY: Rule = { code: "too_big", message: "This changes too much text at once. Change fewer blocks." };
const DENSE: Rule = { code: "guest_marks", message: "This text has too many formatting marks. Split it into more blocks." };
const CODE: Rule = { code: "guest_code", message: "Put code and formulas that take whole lines in a code block." };

/** Security: a field that is not named here is refused, so a new kind of op or field stays closed to guests until it is added. */
const OP_FIELDS: Readonly<Record<string, readonly string[]>> = {
  insert: ["op", "after", "block"],
  update: ["op", "id", "set"],
  delete: ["op", "id"],
  move: ["op", "id", "after"],
};
const BLOCK_FIELDS: ReadonlySet<string> = new Set(["type", "text", "level", "indent", "checked", "language", "rows"]);
const PICTURE_FIELDS: ReadonlySet<string> = new Set(["attachment", "width", "path"]);

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function shapeProblem(op: unknown): Rule | null {
  const kind = record(op) && typeof op.op === "string" && Object.hasOwn(OP_FIELDS, op.op) ? op.op : null;
  if (!record(op) || kind === null) return { code: "bad_op", message: "An op is {op:insert|update|delete|move, ...}." };
  if (Object.hasOwn(op, "seen")) return { code: "guest_seen", message: "A guest's change is checked against the version it was made on, and names no other." };
  if (Object.hasOwn(op, "title")) return { code: "guest_title", message: "Guests can't change the title." };
  if (Object.keys(op).some((field) => !OP_FIELDS[kind]!.includes(field))) return { code: "bad_op", message: `${kind} takes ${OP_FIELDS[kind]!.join(", ")}.` };
  const fields = kind === "insert" ? op.block : kind === "update" ? op.set : {};
  if (!record(fields)) return { code: "bad_op", message: `${kind} needs a block's fields.` };
  const names = Object.keys(fields);
  if (names.some((name) => PICTURE_FIELDS.has(name))) return PICTURE;
  return names.some((name) => !BLOCK_FIELDS.has(name)) ? { code: "bad_op", message: `A block has ${[...BLOCK_FIELDS].join(", ")}.` } : null;
}

/** A picture's "![", unless its "!" is escaped. Also inside inline code, so nothing that hides or shows code hides a picture. */
const PICTURE_START = /(?:^|[^\\])(?:\\\\)*!\[/;

/** The start of a tag, unless its "<" is escaped. Programs differ on where a tag ends, and so on what is one. */
const TAG_START = /(?:^|[^\\])(?:\\\\)*<[a-z!?/]/i;

/** What a line can start with before its text: list, quote and note marks. */
const LINE_MARK = String.raw`[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t])|\[\^[^\]\r\n]*\]:)`;
const DEEP = new RegExp(`^(?:${LINE_MARK}){11}`, "m");

/** The start of code or a formula that runs on into the blocks after it in a Markdown file. */
const FENCE = new RegExp(String.raw`^(?:${LINE_MARK})*[ \t]*(?:\x60{3,}[^\x60\r\n]*$|~{3}|\${2,}[^$\r\n]*$)`, "m");
/** HTML that does the same. A guest can't write it, but others can. */
const OPEN_HTML = new RegExp(String.raw`^(?:${LINE_MARK})*[ \t]*<(?:[!?]|(?:script|pre|style|textarea)\b)`, "im");

function goesOut(address: string): boolean {
  const url = URL.canParse(address) ? new URL(address) : null;
  return url !== null && /^(?:https?|mailto):$/.test(url.protocol);
}

function nodeProblem(node: MarkdownNode, text: string): Rule | null {
  if (node.type === "html" || (node.type === "text" && TAG_START.test(text.slice(node.position!.start.offset, node.position!.end.offset)))) return HTML;
  // A definition gives an address to any "[name]" of the document, a picture's too.
  // Without notes, a program reads a note as a definition.
  if (node.type === "definition" || node.type === "footnoteDefinition" || (node.type === "link" && !goesOut(node.url ?? ""))) return LINK;
  for (const child of node.children ?? []) {
    const problem = nodeProblem(child, text);
    if (problem) return problem;
  }
  return null;
}

function textProblem(block: DocumentBlockContent): Rule | null {
  const text = block.text ?? "";
  if (FENCE.test(text)) return CODE;
  // Without a bracket only a bare web or mail address becomes a link.
  if (!/[[<]/.test(text)) return null;
  if (PICTURE_START.test(text)) return PICTURE;
  // Reading takes seconds on marks this deep, and then fails.
  if (shownAsWritten(text) || DEEP.test(text)) return DENSE;
  for (const { text: source, tree } of markdownReadings(text, blockMarkdown(block))) {
    const problem = nodeProblem(tree, source);
    if (problem) return problem;
  }
  return null;
}

/** `open`: a block of the document can end the code block early in a Markdown file. */
function blockProblem(block: DocumentBlockContent, open: boolean): Rule | null {
  if (block.type === "code") return open ? textProblem({ type: "paragraph", text: block.text ?? "" }) : null;
  if (block.type !== "table") return textProblem(block);
  for (const cell of (block.rows ?? []).flat()) {
    // A Markdown file has each cell on one line, which can join what a line break kept apart.
    for (const text of new Set([cell, cell.replace(/[\r\n]/g, " ")])) {
      const problem = textProblem({ type: "paragraph", text });
      if (problem) return problem;
    }
  }
  return null;
}

const sameText = (a: DocumentBlockContent | null, b: DocumentBlockContent) => a !== null && a.type === b.type && a.text === b.text && JSON.stringify(a.rows) === JSON.stringify(b.rows);

/** Applies the ops of a guest, all or nothing, as `applyDocumentOps` does, with the rules for someone who sees only this
 * document. `ops` comes as the guest sent it. `base` is the version the guest changed.
 * Security: every rule looks at the block as the op leaves it, because "make this code block a paragraph" also turns text
 * into a picture or a link. */
export function applyGuestOps(current: readonly DocumentBlock[], ops: unknown, context: { guest: string; seq: number; base: number; newId(): string }): ApplyResult {
  const refuse = (refused: Refusal[]): ApplyResult => ({ ok: false, refused });
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > L.guestOps) return refuse([{ index: -1, code: "bad_op", message: `Send 1 to ${L.guestOps} ops.` }]);
  if (Buffer.byteLength(JSON.stringify(ops)) > L.guestBytes) return refuse([{ index: -1, code: "too_big", message: `One change holds at most ${L.guestBytes / 1024} KB.` }]);
  if (!Number.isInteger(context.base) || context.base < 0 || context.base >= context.seq) return refuse([{ index: -1, code: "bad_seq", message: "Read the document again." }]);
  const misshapen = ops.flatMap((op, index) => { const problem = shapeProblem(op); return problem ? [{ index, ...problem }] : []; });
  if (misshapen.length) return refuse(misshapen);
  const open = current.some(({ type, text = "" }) => type !== "code" && (FENCE.test(text) || OPEN_HTML.test(text)));
  let read = 0;
  return applyDocumentOps(current, ops, {
    author: { kind: "guest", id: context.guest }, seq: context.seq, base: context.base, newId: context.newId, share: L.guestShare,
    forbidden: (before, next) => {
      if (before?.type === "image" || next?.type === "image") return PICTURE;
      if (!next || sameText(before, next)) return null;
      // A new type for a block sends no text, but all of its text is read again.
      read += (next.text?.length ?? 0) + (next.rows ?? []).flat().join("").length;
      return read > L.guestBytes * 2 ? MANY : blockProblem(next, open);
    },
  });
}

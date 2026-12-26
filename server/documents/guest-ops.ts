import { DOCUMENT_LIMITS as L, type DocumentBlock, type DocumentBlockContent } from "../../shared/document.ts";
import { applyDocumentOps, type ApplyResult, type Refusal } from "./ops.ts";

type Rule = Pick<Refusal, "code" | "message">;

const PICTURE: Rule = { code: "guest_picture", message: "Guests can't add or change pictures." };
const LINK: Rule = { code: "guest_link", message: "A link starts with https://, http:// or mailto:. Put other text with these signs in a code block." };
const HTML: Rule = { code: "guest_html", message: "Guests can't write HTML tags, except in a code block." };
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

/** Whether lists and objects lie deeper in each other than `levels`. No op needs it, and JSON.stringify fails on thousands. */
const nestsBelow = (value: unknown, levels: number): boolean => typeof value === "object" && value !== null && (levels === 0 || Object.values(value).some((one) => nestsBelow(one, levels - 1)));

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

/** What a line can start with before its text: list, quote and note marks. */
const LINE_MARK = String.raw`[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t])|\[\^[^\]\r\n]*\]:)`;

/** The start of code or a formula that runs on into the blocks after it in a Markdown file. */
const FENCE = new RegExp(String.raw`^(?:${LINE_MARK})*[ \t]*(?:\x60{3,}[^\x60\r\n]*$|~{3}|\${2,}[^$\r\n]*$)`, "m");
/** HTML that does the same. A guest can't write it, but others can. */
const OPEN_HTML = new RegExp(String.raw`^(?:${LINE_MARK})*[ \t]*<(?:[!?]|(?:script|pre|style|textarea)\b)`, "im");

/** Security: these look at the letters as they are, also inside inline code and behind a backslash. Programs differ on what
 * is code, an escape, a cell or an item of a list, so what one shows as text can be a tag or a link in another. */
const REFUSED: readonly (readonly [RegExp, Rule])[] = [
  [/!\[/, PICTURE],
  [/<(?!https?:\/\/|mailto:)[a-z!?/]/i, HTML],
  [/\]\((?![ \t\r\n]*<?(?:https?:\/\/|mailto:))/i, LINK],
  // This gives an address to any "[name]" of the document, a picture's too.
  [/\]:/, LINK],
  [FENCE, CODE],
];
/** Inside HTML that another block leaves open, "<https://x onclick=y>" is a tag too. */
const ANY_TAG = /<[a-z!?/]/i;
const textProblem = (text: string, open: boolean): Rule | null => (open && ANY_TAG.test(text) ? HTML : null) ?? REFUSED.find(([sign]) => sign.test(text))?.[1] ?? null;

/** `open`: in a Markdown file, code, a formula or HTML of some block runs on into the blocks after it, and can end a code block early. */
function blockProblem(block: DocumentBlockContent, open: boolean): Rule | null {
  if (block.type === "code" && !open) return null;
  for (const text of [block.text ?? "", ...(block.rows ?? []).flat()]) {
    const problem = textProblem(text, open);
    if (problem) return problem;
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
  if (nestsBelow(ops, 5)) return refuse([{ index: -1, code: "bad_op", message: "An op holds a block, and a block at most rows of cells." }]);
  if (Buffer.byteLength(JSON.stringify(ops)) > L.guestBytes) return refuse([{ index: -1, code: "too_big", message: `One change holds at most ${L.guestBytes / 1024} KB.` }]);
  if (!Number.isInteger(context.base) || context.base < 0 || context.base >= context.seq) return refuse([{ index: -1, code: "bad_seq", message: "Read the document again." }]);
  const misshapen = ops.flatMap((op, index) => { const problem = shapeProblem(op); return problem ? [{ index, ...problem }] : []; });
  if (misshapen.length) return refuse(misshapen);
  const open = current.some(({ type, text = "" }) => type !== "code" && (FENCE.test(text) || OPEN_HTML.test(text)));
  return applyDocumentOps(current, ops, {
    author: { kind: "guest", id: context.guest }, seq: context.seq, base: context.base, newId: context.newId, share: L.guestShare, checksOwn: true,
    forbidden: (before, next) => {
      if (before?.type === "image" || next?.type === "image") return PICTURE;
      return !next || sameText(before, next) ? null : blockProblem(next, open);
    },
  });
}

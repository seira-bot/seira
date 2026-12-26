import {
  DOCUMENT_BLOCK_ID_PATTERN,
  DOCUMENT_BLOCK_TYPES,
  DOCUMENT_LIMITS as L,
  type DocumentAuthor,
  type DocumentBlock,
  type DocumentBlockContent,
  type DocumentBlockType,
} from "../../shared/document.ts";

export interface Refusal { index: number; id?: string; code: string; message: string }

export type ApplyResult =
  | { ok: true; blocks: DocumentBlock[]; added: string[]; changed: string[]; removed: string[] }
  | { ok: false; refused: Refusal[] };

const TYPES: ReadonlySet<string> = new Set(DOCUMENT_BLOCK_TYPES);
const LISTS: ReadonlySet<DocumentBlockType> = new Set(["bullet", "numbered", "todo"]);
/** A name the attachment store gives a picture. */
const PICTURE = /^[A-Za-z0-9-]{1,100}\.(?:png|jpg|gif|webp)$/;
const LANGUAGE = /^[\w+#.-]*$/;
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A block's content as the document keeps it: only the fields its type uses, each checked. A string says what is wrong. */
export function cleanBlock(input: unknown): DocumentBlockContent | string {
  if (!record(input)) return "A block is an object with a type.";
  const type = input.type;
  if (typeof type !== "string" || !TYPES.has(type)) return `type is one of ${DOCUMENT_BLOCK_TYPES.join(", ")}.`;
  const block: DocumentBlockContent = { type: type as DocumentBlockType };
  if (type === "table") {
    const rows = input.rows;
    if (!Array.isArray(rows) || rows.length === 0) return "A table needs rows: an array of rows, each an array of cell texts, the first row its header.";
    if (rows.length > L.tableRows) return `A table has at most ${L.tableRows} rows.`;
    const width = Math.max(...rows.map((row) => (Array.isArray(row) ? row.length : 0)));
    if (width === 0 || width > L.tableColumns) return `A table has 1 to ${L.tableColumns} columns.`;
    const clean: string[][] = [];
    for (const row of rows) {
      if (!Array.isArray(row) || row.some((cell) => typeof cell !== "string" || cell.length > L.cell)) return `Each cell is a text of at most ${L.cell} characters.`;
      clean.push([...(row as string[]), ...Array<string>(width - row.length).fill("")]);
    }
    block.rows = clean;
    return block;
  }
  if (type === "image") {
    if (typeof input.attachment !== "string" || !PICTURE.test(input.attachment)) return "An image needs a picture: a PNG, JPEG, GIF or WebP file.";
    const text = input.text ?? "";
    if (typeof text !== "string" || text.length > L.caption) return `An image's text is a caption of at most ${L.caption} characters.`;
    const width = input.width;
    if (width !== undefined && width !== null && (!Number.isInteger(width) || (width as number) < 1 || (width as number) > 100)) return "width is 1 to 100, in percent.";
    block.attachment = input.attachment;
    if (text.trim()) block.text = text.replace(/\s+/g, " ").trim();
    if (width) block.width = width as number;
    return block;
  }
  if (type !== "divider") {
    const text = input.text ?? "";
    if (typeof text !== "string") return "text is a string.";
    if (text.length > L.text) return `A block's text has at most ${L.text} characters. Split it into more blocks.`;
    block.text = type === "code" ? text : text.replace(/\r\n?/g, "\n");
  }
  if (type === "heading") {
    const level = input.level ?? 1;
    if (level !== 1 && level !== 2 && level !== 3) return "A heading's level is 1, 2 or 3.";
    block.level = level;
  }
  if (LISTS.has(type as DocumentBlockType)) {
    const indent = input.indent ?? 0;
    if (!Number.isInteger(indent) || (indent as number) < 0 || (indent as number) > 4) return "indent is 0 to 4.";
    if (indent) block.indent = indent as number;
  }
  if (type === "todo") block.checked = input.checked === true;
  if (type === "code" && input.language !== undefined) {
    if (typeof input.language !== "string" || input.language.length > L.language || !LANGUAGE.test(input.language)) return "language is a short name such as ts or python.";
    if (input.language) block.language = input.language;
  }
  return block;
}

/** Applies a batch of ops, all or nothing. `base` is the document change the author last read: a block someone else
 * changed after it is refused, so nobody writes over a change they have not seen. An update, delete or move may name
 * `seen`, the block's own seq as the author read it, in place of the base: a bot that read only part of a document
 * has no base that covers the rest. Without a base (-1) only the blocks named that way, or the author's own, change. */
export function applyDocumentOps(current: readonly DocumentBlock[], ops: readonly unknown[], context: {
  author: DocumentAuthor; seq: number; base: number; newId(): string;
  /** Whether this document may show a stored picture that the block did not show before. Without it, none may. */
  pictureOk?(name: string): boolean;
  /** Rules of the author's own, asked for each block an op names or makes: `before` as it stood, `next` as the op leaves
   * it, null when the op only moves or deletes it. */
  forbidden?(before: DocumentBlockContent | null, next: DocumentBlockContent | null): Pick<Refusal, "code" | "message"> | null;
  /** Also checks the author's own changes after `base`: one person or guest can have two pages open. */
  checksOwn?: boolean;
  /** The part of a document's blocks and bytes this author can fill, 1 when absent. */
  share?: number;
}): ApplyResult {
  const blocks = current.map((block) => ({ ...block }));
  const at = (id: string) => blocks.findIndex((block) => block.id === id);
  const refused: Refusal[] = [];
  const added = new Set<string>(), changed = new Set<string>(), removed = new Set<string>();
  const lastAfter = new Map<string, string>();
  const stamp = (block: DocumentBlockContent, id: string): DocumentBlock => ({ ...block, id, seq: context.seq, by: context.author });
  const theirs = (block: DocumentBlock, seen?: number) => block.seq > (seen ?? context.base) && ((context.checksOwn === true && block.seq !== context.seq) || block.by.kind !== context.author.kind || block.by.id !== context.author.id);
  // Security: a picture of another conversation gets the same answer as one that does not exist.
  const pictureRefused = (next: DocumentBlockContent, before: string | undefined, where: { index: number; id?: string }): boolean => {
    if (next.attachment === undefined || next.attachment === before || context.pictureOk?.(next.attachment)) return false;
    refused.push({ ...where, code: "picture_not_found", message: "No such picture in this conversation." });
    return true;
  };
  const isForbidden = (before: DocumentBlockContent | null, next: DocumentBlockContent | null, where: { index: number; id?: string }): boolean => {
    const refusal = context.forbidden?.(before, next);
    if (refusal) refused.push({ ...where, ...refusal });
    return !!refusal;
  };
  // Where a block goes: after `after`, and after the blocks this batch already put there, so they keep their order.
  const position = (after: unknown, index: number): number | null => {
    if (after === undefined) return blocks.length;
    if (after === null) {
      const last = lastAfter.get("");
      return last && at(last) >= 0 ? at(last) + 1 : 0;
    }
    if (typeof after !== "string" || !DOCUMENT_BLOCK_ID_PATTERN.test(after) || at(after) < 0) {
      refused.push({ index, code: "block_not_found", message: `No block ${typeof after === "string" ? `${after} ` : ""}to put it after. Read the document again.` });
      return null;
    }
    const last = lastAfter.get(after);
    return (last && at(last) >= 0 ? at(last) : at(after)) + 1;
  };

  ops.forEach((raw, index) => {
    if (!record(raw) || typeof raw.op !== "string") return void refused.push({ index, code: "bad_op", message: "An op is {op:insert|update|delete|move, ...}." });
    if (raw.op === "insert") {
      const block = cleanBlock(raw.block);
      if (typeof block === "string") return void refused.push({ index, code: "bad_block", message: block });
      if (pictureRefused(block, undefined, { index }) || isForbidden(null, block, { index })) return;
      const where = position(raw.after, index);
      if (where === null) return;
      const id = context.newId();
      blocks.splice(where, 0, stamp(block, id));
      if (raw.after !== undefined) lastAfter.set((raw.after as string | null) ?? "", id);
      added.add(id);
      return;
    }
    const id = raw.id;
    if (typeof id !== "string" || !DOCUMENT_BLOCK_ID_PATTERN.test(id)) return void refused.push({ index, code: "bad_op", message: `${raw.op} needs the id of a block.` });
    const where = at(id);
    if (where < 0) return void refused.push({ index, id, code: "block_not_found", message: "No such block. Read the document again." });
    const block = blocks[where]!;
    const seen = raw.seen;
    if (seen !== undefined && (typeof seen !== "number" || !Number.isInteger(seen) || seen < 0)) {
      return void refused.push({ index, id, code: "bad_op", message: "seen is the block's seq from your read." });
    }
    // Security: a seen above the block's own seq would make any later change look already read.
    if (seen !== undefined && !added.has(id) && seen > block.seq) {
      return void refused.push({ index, id, code: "bad_seq", message: `seen ${seen} is newer than the block (${block.seq}). Read it again.` });
    }
    if (!added.has(id) && theirs(block, seen)) {
      return void refused.push({ index, id, code: "document_changed", message: "Someone else changed this block after your last read. Read it again." });
    }
    if ((raw.op === "delete" || raw.op === "move") && isForbidden(block, null, { index, id })) return;
    if (raw.op === "delete") {
      blocks.splice(where, 1);
      if (added.has(id)) added.delete(id);
      else { removed.add(id); changed.delete(id); }
      return;
    }
    if (raw.op === "move") {
      if (raw.after === id) return void refused.push({ index, id, code: "bad_op", message: "A block can't follow itself." });
      blocks.splice(where, 1);
      const to = position(raw.after, index);
      if (to === null) return void blocks.splice(where, 0, block);
      blocks.splice(to, 0, { ...block, seq: context.seq, by: context.author });
      if (!added.has(id)) changed.add(id);
      return;
    }
    if (raw.op === "update") {
      if (!record(raw.set)) return void refused.push({ index, id, code: "bad_op", message: "update needs set: the fields to change." });
      const { id: _id, seq: _seq, by: _by, ...content } = block;
      const next = cleanBlock({ ...content, ...raw.set });
      if (typeof next === "string") return void refused.push({ index, id, code: "bad_block", message: next });
      if (pictureRefused(next, block.attachment, { index, id }) || isForbidden(block, next, { index, id })) return;
      blocks[where] = stamp(next, id);
      if (!added.has(id)) changed.add(id);
      return;
    }
    refused.push({ index, code: "bad_op", message: "op is insert, update, delete or move." });
  });

  const share = context.share ?? 1, maxBlocks = Math.floor(L.blocks * share);
  if (!refused.length && blocks.length > maxBlocks) refused.push({ index: ops.length - 1, code: "too_big", message: `A document has at most ${maxBlocks} blocks.` });
  if (!refused.length && blocks.filter((block) => block.type === "image").length > L.pictures) refused.push({ index: ops.length - 1, code: "too_big", message: `A document has at most ${L.pictures} pictures.` });
  if (!refused.length && JSON.stringify(blocks).length > Math.floor(L.bytes * share)) refused.push({ index: ops.length - 1, code: "too_big", message: "The document is too large. Start a second document for the rest." });
  if (refused.length) return { ok: false, refused };
  return { ok: true, blocks, added: [...added], changed: [...changed], removed: [...removed] };
}

import type { DocumentBlock, DocumentBlockContent, DocumentOp } from "../../../shared/document";
import { isList, isText } from "./document-keys";

/** Text a person typed that is not saved yet, and the change number they started from. */
export interface Draft { text: string; base: number }

/** A change of shape on its way to the server: the typing taken along, the ops, and the ids its new blocks have here,
 * and the change number of the document the person saw. */
export interface LocalChange {
  base: number;
  /** It makes blocks again, so their text is nowhere else. */
  again?: true;
  typed: ReadonlyMap<string, Draft>;
  ops: readonly DocumentOp[];
  added: readonly string[];
}

/** The blocks as they will read once these changes are saved. */
export function withChanges(blocks: readonly DocumentBlock[], changes: readonly LocalChange[]): DocumentBlock[] {
  const next = blocks.map((block) => ({ ...block }));
  const at = (id: string) => next.findIndex((block) => block.id === id);
  for (const change of changes) {
    for (const [id, draft] of change.typed) {
      const block = next[at(id)];
      if (block) block.text = draft.text;
    }
    let inserted = 0;
    // Like the server: blocks put after the same block in one change keep their order.
    const lastAfter = new Map<string | null, string>();
    for (const op of change.ops) {
      if (op.op === "insert") {
        const id = change.added[inserted++]!;
        const block: DocumentBlock = { ...op.block, id, seq: 0, by: { kind: "person", id: "" } };
        const after = op.after === undefined ? undefined : (lastAfter.get(op.after) ?? op.after);
        next.splice(after === undefined ? next.length : after === null ? 0 : at(after) + 1 || next.length, 0, block);
        if (op.after !== undefined) lastAfter.set(op.after, id);
        continue;
      }
      const from = at(op.id);
      if (from < 0) continue;
      if (op.op === "update") {
        const block = Object.assign(next[from]!, op.set);
        if (!isList(block.type)) delete block.indent;
      }
      else {
        const [block] = next.splice(from, 1);
        if (op.op === "move") next.splice(op.after === undefined ? next.length : op.after === null ? 0 : at(op.after) + 1 || next.length, 0, block!);
      }
    }
  }
  return next;
}

export interface Kept {
  drafts: Map<string, Draft>;
  /** New blocks to make again, in order: the block they followed was refused, so their text can't go back into it. */
  again: { id: string; after: string; block: DocumentBlockContent }[];
}

/** What to keep when changes can't be saved, the first of `changes` being the one that failed. Without typing since
 * then, the text goes back to what it was. Otherwise the text of a block that was never made joins the block before it,
 * or is made again when someone else changed that block, so no new paragraph is lost. */
export function keepTyping(blocks: readonly DocumentBlock[], changes: readonly LocalChange[], drafts: ReadonlyMap<string, Draft>, refused: ReadonlySet<string>): Kept {
  if (drafts.size === 0 && changes.length === 1 && !changes[0]!.again) return { drafts: new Map(changes[0]!.typed), again: [] };
  const shown = withChanges(blocks, changes);
  const texts = new Map(shown.map((block) => [block.id, drafts.get(block.id)?.text ?? block.text ?? ""]));
  const saved = new Map(blocks.map((block) => [block.id, block]));
  const newest = Math.max(0, ...blocks.map((block) => block.seq));
  const bases = new Map<string, number>();
  const typedLast = new Map<string, string>();
  const touched = new Set<string>();
  for (const typed of [...changes.map((change) => change.typed), drafts]) {
    for (const [id, draft] of typed) {
      touched.add(id);
      typedLast.set(id, draft.text);
      bases.set(id, Math.min(bases.get(id) ?? draft.base, draft.base));
    }
  }
  const made = new Map<string, { after: string | null | undefined; text: string; again: boolean }>();
  for (const change of changes) {
    let inserted = 0;
    for (const op of change.ops) {
      if (op.op === "insert") made.set(change.added[inserted++]!, { after: op.after, text: op.block.text ?? "", again: change.again === true });
      else if (op.op === "update" && op.set.text !== undefined) touched.add(op.id);
    }
  }
  // The saved block that a new block goes back to, through the new blocks between them.
  const root = (id: string): string | null | undefined => {
    let at: string | null | undefined = id;
    while (at && made.has(at)) at = made.get(at)!.after;
    return at;
  };
  const again: Kept["again"] = [];
  for (const { id, seq: _seq, by: _by, ...block } of shown) {
    const home = made.has(id) ? root(id) : null;
    if (home && refused.has(home)) again.push({ id, after: home, block: isText(block.type) ? { ...block, text: texts.get(id)! } : block });
  }
  const remade = new Set(again.map((one) => one.id));
  const takes = (id: string) => texts.has(id) && !refused.has(id) && (made.has(id) || isText(saved.get(id)!.type));
  for (const [id, block] of [...made].reverse()) {
    const text = texts.get(id);
    if (!text || remade.has(id)) continue;
    const home = block.after && takes(block.after) ? block.after : blocks.findLast((one) => takes(one.id))?.id;
    if (home === undefined) continue;
    const before = texts.get(home)!;
    texts.set(home, `${before}${(text === block.text && !block.again) || !before ? "" : "\n"}${text}`);
    touched.add(home);
  }
  const keep = new Map<string, Draft>();
  for (const id of touched) {
    const block = saved.get(id), text = texts.get(id) ?? typedLast.get(id);
    if (block && !refused.has(id) && isText(block.type) && text !== undefined && text !== (block.text ?? "")) keep.set(id, { text, base: bases.get(id) ?? newest });
  }
  return { drafts: keep, again };
}

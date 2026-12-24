import type { DocumentBlock, DocumentOp } from "../../../shared/document";
import { isList, isText } from "./document-keys";

/** Text a person typed that is not saved yet, and the change number they started from. */
export interface Draft { text: string; base: number }

/** A change of shape on its way to the server: the typing taken along, the ops, and the ids its new blocks have here. */
export interface LocalChange {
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
    for (const op of change.ops) {
      if (op.op === "insert") {
        const id = change.added[inserted++]!;
        const block: DocumentBlock = { ...op.block, id, seq: 0, by: { kind: "person", id: "" } };
        next.splice(op.after === undefined ? next.length : op.after === null ? 0 : at(op.after) + 1 || next.length, 0, block);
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

/** The typing to keep when changes can't be saved, the first of `changes` being the one that failed. Without typing
 * since then, the text goes back to what it was. Otherwise the text of a block that was never made joins the block
 * before it, so no letter is lost. */
export function typingAfterFailure(blocks: readonly DocumentBlock[], changes: readonly LocalChange[], drafts: ReadonlyMap<string, Draft>): Map<string, Draft> {
  if (drafts.size === 0 && changes.length === 1) return new Map(changes[0]!.typed);
  const shown = withChanges(blocks, changes);
  const texts = new Map(shown.map((block) => [block.id, drafts.get(block.id)?.text ?? block.text ?? ""]));
  const bases = new Map<string, number>();
  const touched = new Set<string>();
  for (const typed of [...changes.map((change) => change.typed), drafts]) {
    for (const [id, draft] of typed) { touched.add(id); bases.set(id, Math.min(bases.get(id) ?? draft.base, draft.base)); }
  }
  const lost = new Map<string, { after: string | null | undefined; text: string }>();
  for (const change of changes) {
    let inserted = 0;
    for (const op of change.ops) {
      if (op.op === "insert") lost.set(change.added[inserted++]!, { after: op.after, text: op.block.text ?? "" });
      else if (op.op === "update" && op.set.text !== undefined) touched.add(op.id);
    }
  }
  const saved = new Map(blocks.map((block) => [block.id, block]));
  const newest = Math.max(0, ...blocks.map((block) => block.seq));
  for (const [id, block] of [...lost].reverse()) {
    const text = texts.get(id);
    if (!text) continue;
    const after = block.after;
    const home = after && texts.has(after) && !(saved.has(after) && !isText(saved.get(after)!.type)) ? after : blocks.findLast((one) => isText(one.type) && texts.has(one.id))?.id;
    if (home === undefined) continue;
    const before = texts.get(home)!;
    texts.set(home, `${before}${text === block.text || !before ? "" : "\n"}${text}`);
    touched.add(home);
  }
  const keep = new Map<string, Draft>();
  for (const id of touched) {
    const block = saved.get(id), text = texts.get(id);
    if (block && isText(block.type) && text !== undefined && text !== (block.text ?? "")) keep.set(id, { text, base: bases.get(id) ?? newest });
  }
  return keep;
}

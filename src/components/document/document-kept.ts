import { closeHistory } from "prosemirror-history";
import type { Node } from "prosemirror-model";
import { Selection, type Transaction } from "prosemirror-state";
import type { Mappable } from "prosemirror-transform";

/** The person's own version of a block that shows someone else's now. `pos` is where the block starts, or where it was when it is gone. */
export interface KeptVersion { key: string; id: string; node: Node; pos: number }

/** The kept versions of every document, by the server's block ids. A page that closed can still lose its last words, so
 * each page only adds and takes away its own, and the open one hears of it. */
export class KeptShelf {
  private lists = new Map<string, readonly KeptVersion[]>();
  private listeners = new Set<() => void>();

  of(documentId: string): readonly KeptVersion[] { return this.lists.get(documentId) ?? []; }
  listen(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  /** `was` and `now`: what the page had and has. */
  change(documentId: string, was: readonly KeptVersion[], now: readonly KeptVersion[]): void {
    const before = new Set(was.map((one) => one.key)), after = new Map(now.map((one) => [one.key, one]));
    const here = this.of(documentId);
    const list = here.filter((one) => after.has(one.key) || !before.has(one.key)).map((one) => after.get(one.key) ?? one);
    const added = now.filter((one) => !before.has(one.key));
    if (list.length + added.length) this.lists.set(documentId, [...list, ...added]);
    else this.lists.delete(documentId);
    if (added.length || list.length < here.length) for (const listener of this.listeners) listener();
  }
}

const placeOf = (doc: Node, id: string): number | null => {
  let found: number | null = null;
  doc.forEach((node, offset) => { if (node.attrs.id === id) found = offset; });
  return found;
};

/** Follows the blocks through a change of the page. */
export function followKept(kept: readonly KeptVersion[], doc: Node, change?: Mappable): KeptVersion[] {
  return kept.map((one) => {
    const pos = placeOf(doc, one.id);
    if (pos !== null) return { ...one, pos };
    const $was = doc.resolve(Math.min(change ? change.map(one.pos) : one.pos, doc.content.size));
    return { ...one, pos: $was.depth ? $was.after(1) : $was.pos };
  });
}

/** Where the version stands on the page: under its block, or between the blocks where that one was. */
export function underBlock(doc: Node, { id, pos }: KeptVersion): number {
  const block = doc.nodeAt(pos);
  return block?.attrs.id === id ? pos + block.nodeSize : pos;
}

/** Puts the person's version in the place of the newer one, as one change for Undo. A block that is gone comes back as a new one. */
export function putBack(tr: Transaction, { id, node, pos }: KeptVersion): Transaction {
  const block = tr.doc.nodeAt(pos), there = block?.attrs.id === id;
  const mine = node.type.create({ ...node.attrs, id: there ? id : null }, node.content);
  tr.replaceWith(pos, there ? pos + block!.nodeSize : pos, mine);
  return closeHistory(tr.setSelection(Selection.near(tr.doc.resolve(pos + mine.nodeSize), -1)).scrollIntoView());
}

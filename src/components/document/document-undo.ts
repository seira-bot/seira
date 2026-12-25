import { redoDepth, undoDepth } from "prosemirror-history";
import type { Node } from "prosemirror-model";
import type { EditorState, Transaction } from "prosemirror-state";

import { blocksOf } from "./document-schema";
import { standing } from "./document-sync";

const idOf = (node: Node) => node.attrs.id as string;

/** An event that may not change the page any more. */
const SPENT = -1;

/** Knows which blocks came from elsewhere after each of the person's own changes. The editor's history moves a change
 * along with news that lands inside it, so a plain Undo of a pasted text would also delete what others wrote there. */
export class OthersWork {
  private news = 0;
  private touched = new Map<string, number>();
  /** For each event of the editor's history, oldest first: the news that the person had seen by then. */
  private stacks: { done: number[]; undone: number[] } = { done: [], undone: [] };

  /** News turned these blocks into those. */
  arrived(before: readonly Node[], after: readonly Node[]): void {
    this.news += 1;
    const kept = standing(before, after), was = new Map(before.map((node) => [idOf(node), node]));
    const here = new Set(after.map(idOf));
    for (const node of after) if (!kept.has(idOf(node)) || was.get(idOf(node)) !== node) this.touched.set(idOf(node), this.news);
    for (const id of was.keys()) if (!here.has(id)) this.touched.set(id, this.news);
  }

  /** The person changed the page, other than with Undo or Redo. */
  changed(state: EditorState): void {
    const { done } = this.stacks, depth = undoDepth(state);
    // The history drops its oldest events only when it takes a new one.
    if (depth !== done.length) { done.push(this.news); this.fit(done, depth); }
    this.fit(this.stacks.undone, redoDepth(state));
  }

  /** The blocks that the page must show after this Undo or Redo, or null when it touches nobody else's work. */
  keep(from: "done" | "undone", before: EditorState, tr: Transaction, after: EditorState): Node[] | null {
    const to = from === "done" ? "undone" : "done";
    let seen = this.stacks[from].pop() ?? SPENT;
    const mine = blocksOf(before.doc);
    const theirs = new Set([...this.touched].filter(([, news]) => news > seen).map(([id]) => id));
    let blocks: Node[] | null = null;
    if (seen === SPENT || theirs.size) {
      blocks = seen === SPENT ? null : withTheirs(before.doc, tr, after.doc, theirs);
      if (!blocks) { seen = SPENT; blocks = mine; }
    }
    this.stacks[to].push(seen);
    this.fit(this.stacks.done, undoDepth(after));
    this.fit(this.stacks.undone, redoDepth(after));
    return blocks;
  }

  private fit(events: number[], depth: number): void {
    if (events.length > depth) events.splice(0, events.length - depth);
    while (events.length < depth) events.unshift(SPENT);
  }
}

/** The page after `tr`, with the blocks of others as they were before it. Null when `tr` splits or joins text of theirs,
 * so that their part and the person's part cannot be told apart. */
function withTheirs(before: Node, tr: Transaction, after: Node, theirs: ReadonlySet<string>): Node[] | null {
  const undone = blocksOf(tr.doc), result = blocksOf(after);
  if (undone.length !== result.length) return null;
  const kept = new Map<string, Node>(), stood = new Map<string, number>();
  let mixed = false;
  before.forEach((node, offset) => {
    if (!theirs.has(idOf(node))) return;
    kept.set(idOf(node), node);
    stood.set(idOf(node), tr.mapping.map(offset, 1));
    if (!node.isLeaf && isMixed(node, offset, tr)) mixed = true;
  });
  if (mixed) return null;

  const blocks: Node[] = [], placed = new Set<string>();
  tr.doc.forEach((node, offset, index) => {
    const id = idOf(node);
    if (!theirs.has(id)) return void blocks.push(result[index]!);
    const saved = kept.get(id);
    if (!saved || placed.has(id)) return;
    // Undo can bring back a block that is still there. The one that comes back stands in its right place.
    if (offset === stood.get(id) && undone.filter((other) => idOf(other) === id).length > 1) return;
    blocks.push(saved);
    placed.add(id);
  });
  const previous: string[] = [];
  before.forEach((node) => {
    const id = idOf(node);
    if (kept.has(id) && !placed.has(id)) {
      const near = previous.findLast((one) => blocks.some((block) => idOf(block) === one));
      blocks.splice(near === undefined ? 0 : blocks.findIndex((block) => idOf(block) === near) + 1, 0, node);
    }
    previous.push(id);
  });
  return blocks;
}

function isMixed(node: Node, offset: number, tr: Transaction): boolean {
  const start = tr.mapping.mapResult(offset + 1, 1), end = tr.mapping.mapResult(offset + node.nodeSize - 1, -1);
  if (start.deletedAcross && end.deletedAcross && end.pos <= start.pos) return false;
  const from = Math.min(start.pos, end.pos), to = Math.max(start.pos, end.pos);
  const home = tr.doc.resolve(from), last = tr.doc.resolve(to);
  if (!home.depth || home.index(0) !== last.index(0)) return true;
  const now = home.node(1);
  return idOf(now) !== idOf(node) || !node.textContent.includes(now.textContent);
}

import { redoDepth, undoDepth } from "prosemirror-history";
import type { Node } from "prosemirror-model";
import type { EditorState, Transaction } from "prosemirror-state";

import { blocksOf } from "./document-schema";
import { standing } from "./document-sync";

const idOf = (node: Node) => node.attrs.id as string;

type Words = Map<string, number>;
/** One event of the editor's history. `seen`: the news that the person had by then. `added`: the words and letters that it
 * put on the page, so the only ones that taking it back may remove. */
interface Change { seen: number; added: Words }

/** An event that may not change the page any more. */
const SPENT = -1;
const spent = (): Change => ({ seen: SPENT, added: new Map() });

/** The words, and their single letters, that `after` has more often than `before`. A word can be made of the person's
 * letters and someone else's, when one typed right beside the other's text or split it. */
function moreWords(before: readonly Node[], after: readonly Node[]): Words {
  const count: Words = new Map();
  const add = (nodes: readonly Node[], other: readonly Node[], by: number) => {
    const same = new Set(other);
    for (const node of nodes) {
      if (same.has(node)) continue;
      const text = `${node.textBetween(0, node.content.size, " ", " ")} ${(node.attrs.attachment as string | undefined) ?? ""}`;
      for (const word of text.split(/\s+/)) for (const part of [word, ...word]) if (part) count.set(part, (count.get(part) ?? 0) + by);
    }
  };
  add(after, before, 1);
  add(before, after, -1);
  return new Map([...count].filter(([, times]) => times > 0));
}

/** Knows which blocks came from elsewhere after each of the person's own changes. The editor's history moves a change
 * along with news that lands inside it, so a plain Undo of a pasted text would also delete what others wrote there. */
export class OthersWork {
  private news = 0;
  private touched = new Map<string, number>();
  /** The events of the editor's history, oldest first. */
  private stacks: { done: Change[]; undone: Change[] } = { done: [], undone: [] };

  /** News turned these blocks into those. */
  arrived(before: readonly Node[], after: readonly Node[]): void {
    this.news += 1;
    const kept = standing(before, after), was = new Map(before.map((node) => [idOf(node), node]));
    const here = new Set(after.map(idOf));
    for (const node of after) if (!kept.has(idOf(node)) || was.get(idOf(node)) !== node) this.touched.set(idOf(node), this.news);
    for (const id of was.keys()) if (!here.has(id)) this.touched.set(id, this.news);
  }

  /** The person changed the page, other than with Undo or Redo. */
  changed(before: EditorState, state: EditorState): void {
    const { done } = this.stacks, depth = undoDepth(state);
    // The history drops its oldest events only when it takes a new one.
    if (depth !== done.length) { done.push({ seen: this.news, added: new Map() }); this.fit(done, depth); }
    const now = done.at(-1);
    if (now) for (const [word, times] of moreWords(blocksOf(before.doc), blocksOf(state.doc))) now.added.set(word, (now.added.get(word) ?? 0) + times);
    this.fit(this.stacks.undone, redoDepth(state));
  }

  /** The blocks that the page must show after this Undo or Redo, or null when it touches nobody else's work. */
  keep(from: "done" | "undone", before: EditorState, tr: Transaction, after: EditorState): Node[] | null {
    const to = from === "done" ? "undone" : "done";
    let { seen, added } = this.stacks[from].pop() ?? spent();
    const mine = blocksOf(before.doc);
    const theirs = new Set([...this.touched].filter(([, news]) => news > seen).map(([id]) => id));
    let blocks: Node[] | null = null;
    if (seen === SPENT || theirs.size) {
      blocks = seen === SPENT ? null : withTheirs(before.doc, tr, after.doc, theirs);
      // Whatever else goes was not the person's to remove, such as others' words that stood in the way of a leftover step.
      if (blocks && [...moreWords(blocks, mine)].some(([word, times]) => times > (added.get(word) ?? 0))) blocks = null;
      if (!blocks) { seen = SPENT; blocks = mine; }
    }
    added = moreWords(mine, blocks ?? blocksOf(after.doc));
    this.stacks[to].push({ seen, added });
    this.fit(this.stacks.done, undoDepth(after));
    this.fit(this.stacks.undone, redoDepth(after));
    return blocks;
  }

  private fit(events: Change[], depth: number): void {
    if (events.length > depth) events.splice(0, events.length - depth);
    while (events.length < depth) events.unshift(spent());
  }
}

/** The page after `tr`, with the blocks of others as they were before it. Null when `tr` splits or joins text of theirs,
 * so that their part and the person's part cannot be told apart. */
function withTheirs(before: Node, tr: Transaction, after: Node, theirs: ReadonlySet<string>): Node[] | null {
  const ids = idsAfter(before, tr), result = blocksOf(after);
  if (ids.length !== result.length) return null;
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
    const id = ids[index]!, now = result[index]!;
    if (!theirs.has(id)) return void blocks.push(id === idOf(node) ? now : now.type.create({ ...now.attrs, id }, now.content));
    const saved = kept.get(id);
    if (!saved || placed.has(id)) return;
    // Undo can bring back a block that is still there. The one that comes back stands in its right place.
    if (offset === stood.get(id) && ids.filter((other) => other === id).length > 1) return;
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

/** The ids of the blocks after `tr`. When it can't take a change back, it can still give a block of the page another id,
 * even that of someone else's block. Such a block keeps its own. */
function idsAfter(before: Node, tr: Transaction): string[] {
  const back = tr.mapping.invert(), given = new Set(blocksOf(tr.doc).map(idOf)), ids: string[] = [];
  tr.doc.forEach((node, offset) => {
    const at = node.isLeaf ? back.mapResult(offset, 1) : back.mapResult(offset + 1, -1);
    const was = at.deleted ? null : before.maybeChild(before.resolve(at.pos).index(0));
    ids.push(idOf(was && !given.has(idOf(was)) ? was : node));
  });
  return ids;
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

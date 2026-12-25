import type { Node } from "prosemirror-model";

import type { DocumentAuthor, DocumentBlock, DocumentBlockContent, DocumentOp } from "../../../shared/document";
import { blockContent, blockNode, sameBlock } from "./document-schema";

/** A block as the server has it. `node` is how the editor shows that content, kept so an untouched block is never rewritten. */
export interface SavedBlock { id: string; content: DocumentBlockContent; node: Node; seq: number; by: DocumentAuthor | null }

const idOf = (node: Node) => node.attrs.id as string;

/** The content with every field its type has, so a missing field and its default compare the same. */
function whole(content: DocumentBlockContent): DocumentBlockContent {
  const { type } = content;
  if (type === "divider") return { type };
  if (type === "image") return { type, attachment: content.attachment, text: content.text ?? "", width: content.width ?? (null as unknown as number) };
  if (type === "table") return { type, rows: content.rows ?? [] };
  const list = type === "bullet" || type === "numbered" || type === "todo";
  return {
    type, text: content.text ?? "",
    ...(type === "heading" ? { level: content.level ?? 1 } : {}), ...(list ? { indent: content.indent ?? 0 } : {}),
    ...(type === "todo" ? { checked: content.checked === true } : {}), ...(type === "code" ? { language: content.language ?? "" } : {}),
  };
}
export const sameContent = (a: DocumentBlockContent, b: DocumentBlockContent) => JSON.stringify(whole(a)) === JSON.stringify(whole(b));

function plain({ id: _id, seq: _seq, by: _by, ...content }: DocumentBlock): DocumentBlockContent {
  return content;
}

/** The server's blocks, under the ids the editor uses. A block that `known` already shows the same way keeps its node. */
export function savedBlocks(blocks: readonly DocumentBlock[], localId: (id: string) => string, known: ReadonlyMap<string, SavedBlock> = new Map()): SavedBlock[] {
  return blocks.map((block) => {
    const id = localId(block.id), content = plain(block), was = known.get(id);
    return { id, content, node: was && sameContent(was.content, content) ? was.node : blockNode(content, id), seq: block.seq, by: block.by };
  });
}

/** Places in `order` of the longest run that is already in rising order: what stays put when the rest moves. */
export function stays(order: readonly number[]): Set<number> {
  const tails: number[] = [], before = order.map(() => -1);
  order.forEach((value, at) => {
    let low = 0, high = tails.length;
    while (low < high) { const mid = (low + high) >> 1; if (order[tails[mid]!]! < value) low = mid + 1; else high = mid; }
    before[at] = low ? tails[low - 1]! : -1;
    tails[low] = at;
  });
  const kept = new Set<number>();
  for (let at = tails.at(-1) ?? -1; at >= 0; at = before[at]!) kept.add(at);
  return kept;
}

/** The blocks that stay where they are when `now` turns into `next`; the rest goes, comes or moves. */
export function standing(now: readonly Node[], next: readonly Node[]): Set<string> {
  const place = new Map(next.map((node, index) => [idOf(node), index]));
  const common = now.map(idOf).filter((id) => place.has(id));
  const still = stays(common.map((id) => place.get(id)!));
  return new Set(common.filter((_id, index) => still.has(index)));
}

/** What turns the saved blocks into the ones in the editor. New blocks come last: the server puts several blocks after the
 * same one in the order they are sent, and their own ids are not known until it answers. */
export function changesFrom(saved: readonly SavedBlock[], now: readonly Node[]): { ops: DocumentOp[]; added: string[] } {
  const was = new Map(saved.map((block, index) => [block.id, { block, index }]));
  const here = new Set(now.map(idOf));
  const ops: DocumentOp[] = [], added: string[] = [];
  for (const node of now) {
    const old = was.get(idOf(node))?.block;
    if (!old || sameBlock(old.node, node)) continue;
    const next = blockContent(node) as unknown as Record<string, unknown>, before = whole(old.content) as unknown as Record<string, unknown>;
    const set = Object.fromEntries(Object.entries(next).filter(([key, value]) => JSON.stringify(before[key]) !== JSON.stringify(value)));
    if (Object.keys(set).length) ops.push({ op: "update", id: old.id, set });
  }
  for (const { id } of saved) if (!here.has(id)) ops.push({ op: "delete", id });
  const kept = now.filter((node) => was.has(idOf(node)));
  const still = stays(kept.map((node) => was.get(idOf(node))!.index));
  kept.forEach((node, at) => { if (!still.has(at)) ops.push({ op: "move", id: idOf(node), after: at ? idOf(kept[at - 1]!) : null }); });
  let after: string | null = null;
  for (const node of now) {
    if (was.has(idOf(node))) { after = idOf(node); continue; }
    ops.push({ op: "insert", after, block: blockContent(node) });
    added.push(idOf(node));
  }
  return { ops, added };
}

/** The saved blocks after the server took these ops. `added` has the editor's ids of the inserts, `sent` the nodes that went out. */
export function afterOps(saved: readonly SavedBlock[], ops: readonly DocumentOp[], added: readonly string[], sent: ReadonlyMap<string, Node>): SavedBlock[] {
  const list = [...saved];
  const at = (id: string) => list.findIndex((block) => block.id === id);
  const last = new Map<string | null, string>();
  let made = 0;
  for (const op of ops) {
    if (op.op === "insert") {
      const id = added[made++]!, node = sent.get(id)!, after = op.after ?? null;
      const from = last.get(after) ?? after;
      list.splice(from === null ? 0 : at(from) + 1, 0, { id, content: op.block, node, seq: 0, by: null });
      last.set(after, id);
      continue;
    }
    const where = at(op.id);
    if (where < 0) continue;
    const block = list[where]!;
    if (op.op === "update") { const node = sent.get(op.id)!; list[where] = { ...block, content: blockContent(node), node }; continue; }
    list.splice(where, 1);
    if (op.op === "move") list.splice(op.after ? at(op.after) + 1 : 0, 0, block);
  }
  return list;
}

/** The person's own unsaved changes, put on top of a newer document. A block that both changed shows the newer document's
 * version: `conflict` says so, and `lost` has the person's own ones that hold words. A block the person is changing that someone else deleted stays, as a new block. */
export function rebase(base: readonly SavedBlock[], now: readonly Node[], newer: readonly SavedBlock[]): { blocks: Node[]; conflict: boolean; lost: Node[] } {
  const was = new Map(base.map((block) => [block.id, block])), theirs = new Map(newer.map((block) => [block.id, block]));
  const mine = new Map(now.map((node) => [idOf(node), node]));
  const lost: Node[] = [];
  let conflict = false;
  const show = (id: string): Node | null => {
    const node = mine.get(id), old = was.get(id), remote = theirs.get(id);
    if (!remote) return node && !(old && sameBlock(old.node, node)) ? node : null;
    if (!old) return node ?? remote.node;
    const theyChanged = !sameContent(old.content, remote.content);
    if (!node) {
      if (!theyChanged) return null;
      conflict = true;
      return remote.node;
    }
    if (!theyChanged) return node;
    if (!sameBlock(old.node, node) && !sameContent(blockContent(node), remote.content)) {
      conflict = true;
      if (node.textContent.trim()) lost.push(node);
    }
    return remote.node;
  };
  const order = (ids: readonly string[]) => ids.filter((id) => was.has(id) && mine.has(id) && theirs.has(id)).join();
  const mineIds = now.map(idOf), baseIds = base.map((block) => block.id), theirIds = newer.map((block) => block.id);
  const moved = order(mineIds) !== order(baseIds);
  const [frame, extra] = moved ? [mineIds, theirIds] : [theirIds, mineIds];
  const ids = [...frame], there = new Set(frame);
  extra.forEach((id, index) => {
    if (there.has(id)) return;
    const before = extra.slice(0, index).findLast((one) => there.has(one));
    ids.splice(before === undefined ? 0 : ids.indexOf(before) + 1, 0, id);
    there.add(id);
  });
  return { blocks: ids.flatMap((id) => show(id) ?? []), conflict, lost };
}

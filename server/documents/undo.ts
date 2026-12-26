import type { DocumentAuthor, DocumentBlock } from "../../shared/document.ts";

/** A document's title, and the change that last set it. */
export interface TitleState { title: string; seq: number; by: DocumentAuthor | null }

/** One block as it was before a write. `prior` is null for a block the write added. */
interface KeptBlock {
  id: string; prior: DocumentBlock | null; moved?: true; removed?: true;
  /** The change that brought this write's version of the block back, when a newer write was undone. */
  back?: number;
}

/** What a write changed, enough to take it back. */
export interface KeptWrite {
  seq: number;
  blocks: KeptBlock[];
  /** The ids in their order before the write, kept only when a block left its place. */
  order: string[];
  /** The title before the write, when the write changed it. */
  title: TitleState | null;
  /** The change that brought this write's title back, when a newer write was undone. */
  titleBack?: number;
}

const isWork = (seq: number | undefined, write: KeptWrite, back: number | undefined) => seq !== undefined && (seq === write.seq || seq === back);

/** After a newer write was undone, its blocks read as `write` left them but carry the undo's change. Notes that on
 * `write`, so its own undo still finds its work. `were` has the change each block came back with. False when nothing is noted. */
export function followUndo(write: KeptWrite, were: ReadonlyMap<string, number>, title: number | null, seq: number): boolean {
  let noted = false;
  for (const kept of write.blocks) if (!kept.removed && isWork(were.get(kept.id), write, kept.back)) { kept.back = seq; noted = true; }
  if (write.title && title !== null && isWork(title, write, write.titleBack)) { write.titleBack = seq; noted = true; }
  return noted;
}

export function keepWrite(input: {
  seq: number; before: readonly DocumentBlock[]; ops: readonly unknown[]; added: readonly string[]; changed: readonly string[]; removed: readonly string[]; title: TitleState | null;
}): KeptWrite {
  const changed = new Set(input.changed), removed = new Set(input.removed);
  const moved = new Set((input.ops as ReadonlyArray<{ op: string; id?: string }>).filter((op) => op.op === "move").map((op) => op.id));
  const blocks: KeptBlock[] = input.added.map((id) => ({ id, prior: null }));
  for (const prior of input.before) {
    if (removed.has(prior.id)) blocks.push({ id: prior.id, prior, removed: true });
    else if (changed.has(prior.id)) blocks.push({ id: prior.id, prior, ...(moved.has(prior.id) ? { moved: true as const } : {}) });
  }
  const leftPlace = blocks.some((one) => one.removed || one.moved);
  return { seq: input.seq, blocks, order: leftPlace ? input.before.map((block) => block.id) : [], title: input.title };
}

/** Puts a block after the nearest block that stood before it and is still there, else before the nearest one that followed it. */
function putBack(blocks: DocumentBlock[], block: DocumentBlock, order: readonly string[], astray: ReadonlySet<string>): void {
  const where = order.indexOf(block.id);
  const find = (id: string) => (astray.has(id) ? -1 : blocks.findIndex((one) => one.id === id));
  for (let i = where - 1; i >= 0; i -= 1) {
    const at = find(order[i]!);
    if (at >= 0) return void blocks.splice(at + 1, 0, block);
  }
  for (let i = where + 1; i < order.length; i += 1) {
    const at = find(order[i]!);
    if (at >= 0) return void blocks.splice(at, 0, block);
  }
  blocks.push(block);
}

/** Takes writes back, the newest first. A block or a title that is not as its write left it is skipped, so a later change
 * by anyone else stays. Each block comes back with the seq it had, so an older write of the same run still finds its own
 * work. The title counts as one restored or skipped item. `left` has what was skipped of each write: a later undo of the
 * change on top brings that work back, and it can then be taken back too. */
export function takeBack(current: { blocks: readonly DocumentBlock[]; title: TitleState }, writes: readonly KeptWrite[], maxBlocks: number) {
  let blocks = [...current.blocks];
  let title = current.title;
  let titleSkipped = false;
  const missed = new Set<string>();
  const left: KeptWrite[] = [];
  for (const write of [...writes].sort((a, b) => b.seq - a.seq)) {
    const now = new Map(blocks.map((block) => [block.id, block]));
    const restores: KeptBlock[] = [];
    const leaving = new Set<string>(), astray = new Set<string>(), stays = new Set<KeptBlock>();
    for (const kept of write.blocks) {
      const intact = kept.removed ? !now.has(kept.id) : isWork(now.get(kept.id)?.seq, write, kept.back);
      if (!intact) {
        missed.add(kept.id);
        // A deleted block that is there again needs nothing more.
        if (!kept.removed) stays.add(kept);
        if (kept.moved) astray.add(kept.id);
      } else if (kept.prior === null || kept.moved) {
        leaving.add(kept.id);
        if (kept.prior) restores.push(kept);
      } else restores.push(kept);
    }
    blocks = blocks.filter((block) => !leaving.has(block.id));
    // A moved block is always put back. A deleted one comes back only while there is room beside those.
    let room = maxBlocks - blocks.length - restores.filter((one) => one.moved).length;
    for (const kept of restores) {
      const { id, prior, moved, removed } = kept;
      if (!moved && !removed) blocks[blocks.findIndex((block) => block.id === id)] = prior!;
      else if (removed && room <= 0) {
        missed.add(id);
        stays.add(kept);
      } else {
        if (removed) room -= 1;
        putBack(blocks, prior!, write.order, astray);
      }
    }
    if (write.title) {
      if (isWork(title.seq, write, write.titleBack)) title = write.title;
      else titleSkipped = true;
    }
    if (stays.size) left.push({ ...write, title: null, blocks: write.blocks.filter((kept) => stays.has(kept)) });
  }

  const were = new Map(current.blocks.map((block) => [block.id, block.seq]));
  const are = new Map(blocks.map((block) => [block.id, block.seq]));
  const restored = new Set([...were.keys(), ...are.keys()].filter((id) => were.get(id) !== are.get(id)));
  const titleRestored = title.seq !== current.title.seq;
  return {
    blocks, title, restored, titleRestored, left,
    skipped: [...missed].filter((id) => !restored.has(id)).length + (titleSkipped && !titleRestored ? 1 : 0),
  };
}

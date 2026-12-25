import { history, redo, undo } from "prosemirror-history";
import { Plugin, type Command, type EditorState, type Transaction } from "prosemirror-state";
import { Mapping, type Step, type StepMap } from "prosemirror-transform";

const KEPT = "document-history-kept";
const plain = history(), past = plain.spec.state!;

/** What Undo, or Redo, has in store, the newest change last. The first item of each change holds a selection. */
interface Changes { items: { length: number; get(at: number): { selection?: unknown }; slice(from: number): Changes["items"] }; eventCount: number }
interface History { done: Changes; undone: Changes; prevTime: number }

/** Undo and Redo of the person's own changes. */
export const ownHistory: Plugin<History> = new Plugin({
  ...plain.spec,
  state: { init: past.init, apply: (tr, was, before, after) => past.apply.call(plain, tr, tr.getMeta(KEPT) ?? was, before, after) },
});

/** Cuts off the oldest changes, as the library does when there are too many. */
function newest({ items, constructor }: Changes, count: number): Changes {
  let from = items.length;
  for (let left = count; left > 0;) if (items.get(--from).selection) left -= 1;
  return new (constructor as new (items: Changes["items"], count: number) => Changes)(items.slice(from), count);
}

type Part = readonly [from: number, to: number];

/** For each of these changes, made one after the other, the parts of the page it touches: all inside a block, or the place
 * between two. */
function reach(changes: readonly Transaction[]): Part[][] {
  let back: StepMap[] = [];
  return changes.map(({ steps, docs, mapping }) => steps.map((step, index) => {
    // Bold, a tick or a width changes no positions, so the places come from the step itself.
    const { pos, from = pos!, to = pos! } = step as Step & { pos?: number; from?: number; to?: number };
    const doc = docs[index]!, start = doc.resolve(from), end = doc.resolve(to), only = pos === undefined || start.depth ? null : doc.nodeAt(pos);
    const home = new Mapping(back);
    back = [mapping.maps[index]!.invert(), ...back];
    return only ? [home.map(pos! + 1, -1), home.map(pos! + Math.max(1, only.nodeSize - 1), 1)]
      : [home.map(start.depth ? start.start(1) : from, -1), home.map(end.depth ? end.end(1) : to, 1)];
  }));
}

/** `news`, a change from elsewhere. Undo and Redo each keep their newest changes, up to the first one that it lands in or
 * touches: there the person's change can't be told apart from it any more. */
export function keepHistory(state: EditorState, news: Transaction): Transaction {
  const touched = reach([news]).flat(), was = ownHistory.getState(state)!;
  const keep = (all: Changes, command: Command) => {
    const changes: Transaction[] = [];
    let at = state.reconfigure({ plugins: [ownHistory] });
    while (command(at, (tr) => { changes.push(tr); at = at.apply(tr); }));
    const met = reach(changes).findIndex((parts) => parts.some(([from, to]) => touched.some(([start, end]) => start <= to && from <= end)));
    return met < 0 ? all : newest(all, met);
  };
  const done = keep(was.done, undo), undone = keep(was.undone, redo);
  // Without a change to go on with, the next one starts a new group.
  return news.setMeta(KEPT, { ...was, done, undone, prevTime: done.eventCount && was.prevTime });
}

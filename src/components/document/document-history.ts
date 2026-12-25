import { history, redo, undo } from "prosemirror-history";
import { Plugin, type Command, type EditorState, type Transaction } from "prosemirror-state";
import { Mapping, type Step, type StepMap } from "prosemirror-transform";

const FRESH = "document-history-fresh";
const plain = history(), past = plain.spec.state!;

/** Undo and Redo of the person's own changes. */
export const ownHistory: Plugin = new Plugin({
  ...plain.spec,
  state: {
    init: past.init,
    apply: (tr, was, before, after) => (tr.getMeta(FRESH) ? past.init.call(plain, {}, after) : past.apply.call(plain, tr, was, before, after)),
  },
});

type Part = readonly [from: number, to: number];

/** The parts of the page that these changes touch, one change after the other: all inside a block, or the place between two. */
function reach(changes: readonly Transaction[]): Part[] {
  const parts: Part[] = [];
  let back: StepMap[] = [];
  for (const { steps, docs, mapping } of changes) steps.forEach((step, index) => {
    // Bold, a tick or a width changes no positions, so the places come from the step itself.
    const { pos, from = pos!, to = pos! } = step as Step & { pos?: number; from?: number; to?: number };
    const doc = docs[index]!, start = doc.resolve(from), end = doc.resolve(to), only = pos === undefined || start.depth ? null : doc.nodeAt(pos);
    const home = new Mapping(back);
    parts.push(only ? [home.map(pos! + 1, -1), home.map(pos! + Math.max(1, only.nodeSize - 1), 1)]
      : [home.map(start.depth ? start.start(1) : from, -1), home.map(end.depth ? end.end(1) : to, 1)]);
    back = [mapping.maps[index]!.invert(), ...back];
  });
  return parts;
}

/** `news`, a change from elsewhere. Undo and Redo start fresh when it lands in a part of the page that they would change, or
 * at its edge: the person's change there can't be told apart from it any more. */
export function keepHistory(state: EditorState, news: Transaction): Transaction {
  const steps = (command: Command) => {
    const list: Transaction[] = [];
    let at = state.reconfigure({ plugins: [ownHistory] });
    while (command(at, (tr) => { list.push(tr); at = at.apply(tr); }));
    return reach(list);
  };
  const touched = reach([news]);
  const meets = ([from, to]: Part) => touched.some(([start, end]) => start <= to && from <= end);
  return steps(undo).some(meets) || steps(redo).some(meets) ? news.setMeta(FRESH, true) : news;
}

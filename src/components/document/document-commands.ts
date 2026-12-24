import { chainCommands, exitCode, joinBackward, newlineInCode, selectNodeBackward, toggleMark } from "prosemirror-commands";
import { closeHistory } from "prosemirror-history";
import type { MarkType, Node } from "prosemirror-model";
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection, type Command, type EditorState, type Transaction } from "prosemirror-state";
import { goToNextCell } from "prosemirror-tables";

import { DOCUMENT_LIMITS, type DocumentBlockContent } from "../../../shared/document";
import { shortcut } from "./document-keys";
import { M, N, SAFE_LINK, blockNode, documentSchema, isLine, isListNode, isPlain } from "./document-schema";
import { addRow, cellAt } from "./document-tables";

/** The top-level block around a position, with where it starts and its place in the document. */
export function blockAt(state: EditorState, pos = state.selection.from): { node: Node; pos: number; index: number } | null {
  const $pos = state.doc.resolve(Math.min(pos, state.doc.content.size));
  const index = $pos.index(0), node = state.doc.maybeChild(index);
  return node ? { node, pos: $pos.depth ? $pos.before(1) : $pos.pos, index } : null;
}

/** The top-level blocks the selection touches. */
export function selectedBlocks(state: EditorState): { node: Node; pos: number }[] {
  const { from, to } = state.selection, list: { node: Node; pos: number }[] = [];
  state.doc.forEach((node, pos) => { if (pos < Math.max(to, from + 1) && pos + node.nodeSize > from) list.push({ node, pos }); });
  return list;
}

/** Turns the selected text blocks into this type. Asking for the type they all have makes them plain text again. */
export function turnInto(content: DocumentBlockContent): Command {
  return (state, dispatch) => {
    const list = selectedBlocks(state).filter(({ node }) => isLine(node));
    if (!list.length) return false;
    const like = blockNode({ text: "", ...content }, null);
    const same = list.every(({ node }) => node.type === like.type && (like.type !== N.heading || node.attrs.level === like.attrs.level));
    const type = same ? N.paragraph! : like.type;
    const attrs = (old: Node) => ({
      ...(same ? {} : like.attrs), id: old.attrs.id as string,
      ...(!same && isListNode(like) && isListNode(old) ? { indent: old.attrs.indent as number } : {}),
    });
    if (dispatch) {
      const tr = state.tr;
      for (const { node, pos } of [...list].reverse()) tr.setBlockType(pos + 1, pos + 1 + node.content.size, type, attrs);
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

const isEmptyLine = (node: Node) => isLine(node) && node.type !== N.code && node.content.size === 0;

/** Puts pictures in at this block: in place of an empty line, else after it. The caret stays where the person has it. */
export function insertPictures(blockId: string, pictures: readonly DocumentBlockContent[]): Command {
  return (state, dispatch) => {
    let at = state.doc.content.size, line: Node | null = null;
    state.doc.forEach((node, pos) => { if (node.attrs.id === blockId) { at = pos + node.nodeSize; line = node; } });
    if (!dispatch) return true;
    const tr = state.tr, nodes = pictures.map((one) => blockNode(one, null)), size = nodes.reduce((sum, node) => sum + node.nodeSize, 0);
    tr.insert(at, nodes);
    if (at + size === tr.doc.content.size) tr.insert(at + size, N.paragraph!.create());
    const empty = line as Node | null;
    if (empty && isEmptyLine(empty)) {
      const caret = state.selection.empty && state.selection.from === at - 1;
      tr.delete(at - empty.nodeSize, at);
      if (caret) tr.setSelection(TextSelection.near(tr.doc.resolve(at - empty.nodeSize + size)));
    }
    dispatch(tr);
    return true;
  };
}

export const setPictureWidth = (pos: number, width: number | null): Command => (state, dispatch) => {
  if (state.doc.nodeAt(pos)?.type !== N.image) return false;
  if (dispatch) dispatch(state.tr.setNodeAttribute(pos, "width", width));
  return true;
};

/** Puts a new block where the caret is: in place of an empty line, else after the block. */
export function insertBlock(content: DocumentBlockContent): Command {
  return (state, dispatch) => {
    const here = blockAt(state);
    if (!here) return false;
    if (!dispatch) return true;
    const empty = isEmptyLine(here.node);
    const node = blockNode({ text: "", ...content }, empty ? (here.node.attrs.id as string) : null);
    const tr = state.tr, at = empty ? here.pos : here.pos + here.node.nodeSize;
    if (empty) tr.replaceWith(here.pos, here.pos + here.node.nodeSize, node);
    else tr.insert(at, node);
    const next = at + node.nodeSize;
    if (!node.isTextblock && next >= tr.doc.content.size) tr.insert(next, N.paragraph!.create());
    tr.setSelection(TextSelection.near(tr.doc.resolve(node.type === N.divider ? next + 1 : at + 1)));
    dispatch(tr.scrollIntoView());
    return true;
  };
}

export function moveBlock(pos: number, step: -1 | 1): Command {
  return (state, dispatch) => {
    const node = state.doc.nodeAt(pos), index = state.doc.resolve(pos).index(0);
    if (!node || index + step < 0 || index + step >= state.doc.childCount) return false;
    if (!dispatch) return true;
    const other = state.doc.child(index + step), to = step < 0 ? pos - other.nodeSize : pos + other.nodeSize;
    const { anchor, head } = state.selection, inside = anchor > pos && anchor < pos + node.nodeSize && head > pos && head < pos + node.nodeSize;
    const tr = state.tr.delete(pos, pos + node.nodeSize).insert(to, node);
    if (inside && state.selection instanceof TextSelection) tr.setSelection(TextSelection.create(tr.doc, anchor - pos + to, head - pos + to));
    dispatch(tr.scrollIntoView());
    return true;
  };
}

export function deleteBlock(pos: number): Command {
  return (state, dispatch) => {
    const node = state.doc.nodeAt(pos);
    if (!node) return false;
    if (dispatch) dispatch(state.doc.childCount === 1 ? state.tr.replaceWith(pos, pos + node.nodeSize, N.paragraph!.create()) : state.tr.delete(pos, pos + node.nodeSize));
    return true;
  };
}

export function duplicateBlock(pos: number): Command {
  return (state, dispatch) => {
    const node = state.doc.nodeAt(pos);
    if (!node) return false;
    if (dispatch) dispatch(state.tr.insert(pos + node.nodeSize, node.type.create({ ...node.attrs, id: null }, node.content)));
    return true;
  };
}

/** Puts the block at `pos` before the one that starts at `to`, or last when `to` is the end. */
export function dropBlock(pos: number, to: number): Command {
  return (state, dispatch) => {
    const node = state.doc.nodeAt(pos);
    if (!node || (to >= pos && to <= pos + node.nodeSize)) return false;
    if (dispatch) dispatch(state.tr.delete(pos, pos + node.nodeSize).insert(to > pos ? to - node.nodeSize : to, node));
    return true;
  };
}

const moveHere = (step: -1 | 1): Command => (state, dispatch) => { const here = blockAt(state); return here ? moveBlock(here.pos, step)(state, dispatch) : false; };

export const insertBreak: Command = (state, dispatch) => {
  if (!state.selection.$from.parent.inlineContent || isPlain(state.selection.$from.parent)) return false;
  if (dispatch) dispatch(state.tr.replaceSelectionWith(N.hard_break!.create()).scrollIntoView());
  return true;
};

const enter: Command = (state, dispatch) => {
  const { $from, empty } = state.selection, block = $from.parent;
  if (!block.isTextblock) return false;
  if (block.type === N.table_cell) {
    const cell = cellAt(state);
    if (!cell) return false;
    if (cell.row + 1 < cell.rows) { if (dispatch) dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(cell.at(cell.row + 1, cell.column) + 1))).scrollIntoView()); return true; }
    const after = cell.pos + cell.table.nodeSize;
    if (dispatch) {
      const tr = state.tr;
      if (after >= tr.doc.content.size) tr.insert(after, N.paragraph!.create());
      dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(after + 1))).scrollIntoView());
    }
    return true;
  }
  if (block.type === N.code) {
    // Two empty lines at the end leave the code.
    if (!empty || $from.parentOffset !== block.content.size || !block.textContent.endsWith("\n\n")) return newlineInCode(state, dispatch);
    if (dispatch) {
      const end = $from.after(1);
      const tr = state.tr.insert(end, N.paragraph!.create()).delete($from.pos - 2, $from.pos);
      dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(end - 1))).scrollIntoView());
    }
    return true;
  }
  if (block.type === N.image) {
    const after = $from.after(1);
    if (dispatch) { const tr = state.tr.insert(after, N.paragraph!.create()); dispatch(tr.setSelection(TextSelection.create(tr.doc, after + 1)).scrollIntoView()); }
    return true;
  }
  const pos = $from.before();
  if (isListNode(block) && block.content.size === 0) return (block.attrs.indent as number) > 0 ? indent(-1)(state, dispatch) : turnInto({ type: "paragraph" })(state, dispatch);
  if (!isListNode(block) && block.type !== N.paragraph && empty && $from.parentOffset === 0 && block.content.size > 0) {
    if (dispatch) dispatch(state.tr.insert(pos, N.paragraph!.create()).scrollIntoView());
    return true;
  }
  if (!dispatch) return true;
  let tr: Transaction = state.tr.deleteSelection();
  const at = tr.selection.$from, first = at.parent;
  const type = isListNode(first) ? first.type : N.paragraph!;
  tr = tr.split(at.pos, 1, [{ type, attrs: isListNode(first) ? { ...first.attrs, id: null, ...(first.type === N.todo ? { checked: false } : {}) } : { id: null } }]);
  dispatch(tr.scrollIntoView());
  return true;
};

const backspace: Command = (state, dispatch, view) => {
  const { $from, empty } = state.selection, block = $from.parent;
  if (!empty || !block.isTextblock || $from.parentOffset > 0 || block.type === N.table_cell) return false;
  if (isListNode(block) && (block.attrs.indent as number) > 0) return indent(-1)(state, dispatch);
  if (block.type === N.image) { if (dispatch) dispatch(state.tr.setSelection(NodeSelection.create(state.doc, $from.before()))); return true; }
  if (block.type !== N.paragraph) return turnInto({ type: "paragraph" })(state, dispatch);
  const before = $from.index(0) > 0 ? state.doc.child($from.index(0) - 1) : null;
  if (!before) return true;
  if (!isLine(before)) {
    if (block.content.size) return selectNodeBackward(state, dispatch, view);
    // An empty line after a table or a divider goes, and the caret stays at the end of what is before it.
    if (dispatch) {
      const pos = $from.before(), tr = state.tr.delete(pos, $from.after());
      dispatch(tr.setSelection(before.type === N.table ? TextSelection.near(tr.doc.resolve(pos - 1), -1) : NodeSelection.create(tr.doc, pos - before.nodeSize)).scrollIntoView());
    }
    return true;
  }
  if (before.type === N.code && block.content.size) return false;
  return joinBackward(state, dispatch, view);
};

export function indent(step: -1 | 1): Command {
  return (state, dispatch) => {
    const list = selectedBlocks(state).filter(({ node }) => isListNode(node));
    if (!list.length) return false;
    if (dispatch) {
      const tr = state.tr;
      for (const { node, pos } of list) tr.setNodeAttribute(pos, "indent", Math.max(0, Math.min(4, (node.attrs.indent as number) + step)));
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

const nextCell: Command = (state, dispatch) => {
  const cell = cellAt(state);
  if (!cell) return false;
  if (goToNextCell(1)(state, dispatch)) return true;
  if (cell.rows >= DOCUMENT_LIMITS.tableRows) return true;
  if (dispatch) dispatch(addRow(state.tr, cell, cell.rows).scrollIntoView());
  return true;
};
const codeTab: Command = (state, dispatch) => {
  if (state.selection.$from.parent.type !== N.code) return false;
  if (dispatch) dispatch(state.tr.insertText("  ").scrollIntoView());
  return true;
};

const toggleChecked: Command = (state, dispatch) => {
  const list = selectedBlocks(state).filter(({ node }) => node.type === N.todo);
  if (!list.length) return false;
  if (dispatch) {
    const tr = state.tr, checked = !list.every(({ node }) => node.attrs.checked);
    for (const { pos } of list) tr.setNodeAttribute(pos, "checked", checked);
    dispatch(tr);
  }
  return true;
};

/** All of the selected text has this mark. At a caret: the next letter gets it. */
export function hasMark(state: EditorState, mark: MarkType): boolean {
  const { empty, $from, ranges } = state.selection;
  if (empty) return mark.isInSet(state.storedMarks ?? $from.marks()) !== undefined;
  let any = false, all = true;
  for (const range of ranges) state.doc.nodesBetween(range.$from.pos, range.$to.pos, (node) => {
    if (!node.isText) return;
    any = true;
    if (!mark.isInSet(node.marks)) all = false;
  });
  return any && all;
}

export const toggle = (mark: MarkType): Command => toggleMark(mark, null, { removeWhenPresent: false });

/** Puts a link on the selected text, or on `text` at the caret. An empty address takes the link away. */
export function setLink(range: { from: number; to: number }, href: string): Command {
  return (state, dispatch) => {
    if (href && !SAFE_LINK.test(href)) return false;
    if (dispatch) {
      const tr = state.tr;
      if (range.from === range.to && href) tr.insert(range.from, documentSchema.text(href, [M.link!.create({ href })]));
      else {
        tr.removeMark(range.from, range.to, M.link!);
        if (href) tr.addMark(range.from, range.to, M.link!.create({ href }));
      }
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

/** What the person types after "/", while the menu it opens may show. `from` is where the "/" is. */
export const slashKey = new PluginKey<{ from: number; query: string } | null>("document-slash");
export const slashMenu = new Plugin<{ from: number; query: string } | null>({
  key: slashKey,
  state: {
    init: () => null,
    apply(tr, was, _old, state) {
      const set = tr.getMeta(slashKey) as { from: number } | "close" | undefined;
      const from = set === "close" ? null : set ? set.from : was && tr.mapping.map(was.from, -1);
      if (from === null || !state.selection.empty) return null;
      const { $from } = state.selection;
      if (!$from.parent.isTextblock || from < $from.start() || from >= $from.pos) return null;
      const typed = state.doc.textBetween(from, $from.pos, "\n", "\ufffc");
      return typed.startsWith("/") && typed.length <= 24 && !/\s\s|\n/.test(typed) ? { from, query: typed.slice(1) } : null;
    },
  },
  props: {
    handleTextInput(view, from, to, text) {
      const $from = view.state.doc.resolve(from);
      if (text !== "/" || $from.depth !== 1 || isPlain($from.parent)) return false;
      const before = $from.parent.textBetween(0, $from.parentOffset, undefined, "\ufffc");
      if (before && !/\s$/.test(before)) return false;
      view.dispatch(view.state.tr.insertText("/", from, to).setMeta(slashKey, { from }).scrollIntoView());
      return true;
    },
  },
});

/** Takes the text between these two places away and runs the command, as one step for Undo. */
export function instead(from: number, to: number, command: Command): Command {
  return (state, dispatch) => {
    const tr = closeHistory(state.tr.delete(from, to)), after = state.apply(tr);
    return command(after, dispatch && ((next) => {
      for (const step of next.steps) tr.step(step);
      dispatch(tr.setSelection(Selection.fromJSON(tr.doc, next.selection.toJSON())).scrollIntoView());
    }));
  };
}

/** The link around the caret or under the selection, whole. */
export function linkAt(state: EditorState): { from: number; to: number; href: string } | null {
  const { $from, from, to, empty } = state.selection;
  if (!$from.parent.inlineContent) return null;
  const start = $from.start();
  let found: { from: number; to: number; href: string } | null = null;
  $from.parent.forEach((node, offset) => {
    const mark = M.link!.isInSet(node.marks), at = start + offset, end = at + node.nodeSize;
    if (!mark) return;
    const last: { from: number; to: number; href: string } | null = found;
    if (last && last.to === at && last.href === mark.attrs.href && last.to >= from) { found = { ...last, to: end }; return; }
    if (last && last.to >= to && last.from <= from) return;
    const touches = empty ? at <= from && end >= from : at < to && end > from;
    if (touches || (at < from && end <= from)) found = { from: at, to: end, href: mark.attrs.href as string };
  });
  const link = found as { from: number; to: number; href: string } | null;
  return link && link.from <= from && link.to >= to ? link : null;
}

const plainText: Command = (state, dispatch) => {
  const styled = selectedBlocks(state).find(({ node }) => isLine(node) && node.type !== N.paragraph);
  return styled ? turnInto({ type: "paragraph" })(state, dispatch) : false;
};

export const blockCommands: Record<string, Command> = {
  Enter: enter,
  "Shift-Enter": chainCommands(codeLine, insertBreak),
  "Mod-Enter": chainCommands(toggleChecked, exitCode),
  Backspace: backspace,
  Tab: chainCommands(indent(1), nextCell, codeTab),
  "Shift-Tab": chainCommands(indent(-1), goToNextCell(-1)),
  "Mod-b": toggle(M.bold!),
  "Mod-i": toggle(M.italic!),
  "Mod-Shift-x": toggle(M.strike!),
  "Mod-e": toggle(M.mono!),
  "Mod-Alt-0": plainText,
  "Mod-Alt-1": turnInto({ type: "heading", level: 1 }),
  "Mod-Alt-2": turnInto({ type: "heading", level: 2 }),
  "Mod-Alt-3": turnInto({ type: "heading", level: 3 }),
  "Mod-Shift-7": turnInto({ type: "numbered" }),
  "Mod-Shift-8": turnInto({ type: "bullet" }),
  "Mod-Shift-9": turnInto({ type: "todo" }),
  "Alt-Shift-ArrowUp": moveHere(-1),
  "Alt-Shift-ArrowDown": moveHere(1),
};

function codeLine(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  return state.selection.$from.parent.type === N.code ? newlineInCode(state, dispatch) : false;
}

const TYPED_MARKS: { sign: RegExp; mark: MarkType }[] = [
  { sign: /\*\*([^\s*](?:[^*]*[^\s*])?)\*\*$/, mark: M.bold! },
  { sign: /~~([^\s~](?:[^~]*[^\s~])?)~~$/, mark: M.strike! },
  { sign: /`([^`]+)`$/, mark: M.mono! },
  { sign: /(?<![*\w])\*([^\s*](?:[^*]*[^\s*])?)\*$/, mark: M.italic! },
  { sign: /(?<![_\w])_([^\s_](?:[^_]*[^\s_])?)_$/, mark: M.italic! },
];
const TYPED_ADDRESS = /(?:^|\s)(https?:\/\/[^\s<>]+[\w/])[.,;:!?)]*$/i;

/** Markdown signs do their work while the person types them: "# " makes a heading, "**bold**" makes bold text. */
export function typingShortcuts(): Plugin {
  return new Plugin({
    props: {
      handleTextInput(view, from, to, text) {
        if (view.composing) return false;
        const { state } = view, $from = state.doc.resolve(from), block = $from.parent;
        if (from !== to || !block.isTextblock || isPlain(block)) return false;
        const start = $from.start(), before = block.textBetween(0, $from.parentOffset, undefined, "\ufffc");
        const typed = before + text;
        if (block.type === N.paragraph && $from.depth === 1) {
          if (typed === "---" && block.content.size === 2) { view.dispatch(state.tr.delete(start, from)); return insertBlock({ type: "divider" })(view.state, view.dispatch); }
          const turned = shortcut(typed);
          if (turned && turned.rest === "") {
            const like = blockNode({ text: "", ...turned.set }, block.attrs.id as string);
            const tr = state.tr.delete(start, from);
            view.dispatch(closeHistory(tr.setBlockType(start, start, like.type, like.attrs)));
            return true;
          }
        }
        if (M.mono!.isInSet($from.marks())) return false;
        if (/\s/.test(text)) {
          const address = TYPED_ADDRESS.exec(before);
          if (address) {
            const at = start + address.index + address[0].indexOf(address[1]!);
            if (!state.doc.rangeHasMark(at, at + address[1]!.length, M.link!)) {
              view.dispatch(state.tr.addMark(at, at + address[1]!.length, M.link!.create({ href: address[1] })).insertText(text, from));
              return true;
            }
          }
          return false;
        }
        for (const { sign, mark } of TYPED_MARKS) {
          const match = sign.exec(typed);
          if (!match || match[0].includes("\ufffc")) continue;
          const inner = match[1]!, at = start + match.index, open = (match[0].length - inner.length) / 2;
          const tr = state.tr.delete(at + open + inner.length, from).delete(at, at + open).addMark(at, at + inner.length, mark.create());
          view.dispatch(closeHistory(tr.removeStoredMark(mark)));
          return true;
        }
        return false;
      },
    },
  });
}

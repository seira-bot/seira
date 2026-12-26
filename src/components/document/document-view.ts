import type { Node } from "prosemirror-model";
import type { EditorState } from "prosemirror-state";
import { Decoration, DecorationSet, type EditorView, type NodeView, type NodeViewConstructor } from "prosemirror-view";

import { t } from "@/lib/i18n";
import { underBlock, type KeptVersion } from "./document-kept";
import { N, isBlank, isListNode, pictureAddress } from "./document-schema";

/** Numbers of the numbered items by block place, counting again after a block that is no list item. */
export function listNumbers(doc: Node): Map<number, number> {
  const numbers = new Map<number, number>(), counts: number[] = [];
  doc.forEach((node, _offset, index) => {
    if (node.type !== N.numbered) {
      if (!isListNode(node)) counts.length = 0;
      else counts.length = Math.min(counts.length, (node.attrs.indent as number) + 1);
      return;
    }
    const depth = node.attrs.indent as number;
    counts.length = depth + 1;
    counts[depth] = (counts[depth] ?? 0) + 1;
    numbers.set(index, counts[depth]!);
  });
  return numbers;
}

/** A place under a block where React draws the person's own version of it. */
export interface KeptPlace { dom: HTMLElement; key: string }

function keptPlace({ key }: KeptVersion, pos: number, places: Places<KeptPlace>): Decoration {
  let place: KeptPlace | null = null;
  return Decoration.widget(pos, () => {
    const dom = document.createElement("div");
    place = { dom, key };
    places.add(place);
    return dom;
  }, { key, side: -1, ignoreSelection: true, stopEvent: () => true, destroy: () => { if (place) places.remove(place); } });
}

/** What shows around the text and is not part of it: list numbers, the hint in an empty line, marks on a bot's changes, the
 * person's own versions that lost. */
export function documentDecorations(state: EditorState, options: { canWrite: boolean; changed: ReadonlySet<string> }, kept: readonly KeptVersion[], places: Places<KeptPlace>): DecorationSet {
  const list = kept.map((one) => keptPlace(one, underBlock(state.doc, one), places)), numbers = listNumbers(state.doc), { $from, empty } = state.selection;
  const here = empty ? $from.index(0) : -1, blank = isBlank(state.doc);
  state.doc.forEach((node, offset, index) => {
    const attrs: Record<string, string> = {};
    const number = numbers.get(index);
    if (number !== undefined) attrs["data-number"] = `${number}.`;
    if (options.changed.has(node.attrs.id as string)) attrs["data-changed"] = "true";
    if (node.type === N.image && index === here) attrs.class = "doc-here";
    if (options.canWrite && node.isTextblock && node.content.size === 0) {
      if (node.type === N.heading) attrs["data-placeholder"] = t(`document.type.heading${node.attrs.level as 1 | 2 | 3}`);
      else if (node.type === N.paragraph && (index === here || blank)) attrs["data-placeholder"] = t("document.placeholder");
    }
    if (Object.keys(attrs).length) list.push(Decoration.node(offset, offset + node.nodeSize, attrs));
    if (node.type === N.table) {
      let at = offset + 2;
      node.firstChild!.forEach((cell) => { list.push(Decoration.node(at, at + cell.nodeSize, { role: "columnheader" })); at += cell.nodeSize; });
    }
  });
  return DecorationSet.create(state.doc, list);
}

/** A to-do: its box, then its text. */
class TodoView implements NodeView {
  dom = document.createElement("div");
  contentDOM = document.createElement("div");
  private box = document.createElement("button");
  private node: Node;

  constructor(node: Node, view: EditorView, getPos: () => number | undefined) {
    this.node = node;
    this.box.type = "button";
    this.box.contentEditable = "false";
    this.box.className = "doc-box";
    this.box.setAttribute("role", "checkbox");
    this.box.setAttribute("aria-label", t("document.todo.done"));
    this.box.addEventListener("mousedown", (event) => event.preventDefault());
    this.box.addEventListener("click", () => {
      const pos = getPos();
      if (view.editable && pos !== undefined) view.dispatch(view.state.tr.setNodeAttribute(pos, "checked", !this.node.attrs.checked));
    });
    this.dom.append(this.box, this.contentDOM);
    this.contentDOM.className = "doc-todo-text";
    this.dom.dir = "auto";
    this.dom.dataset.blockType = "todo";
    this.show(node, view);
  }

  private show(node: Node, view?: EditorView) {
    this.node = node;
    this.dom.dataset.documentBlock = String(node.attrs.id ?? "");
    this.dom.dataset.indent = String(node.attrs.indent);
    this.dom.dataset.checked = String(node.attrs.checked);
    this.box.setAttribute("aria-checked", String(node.attrs.checked));
    if (view) this.box.disabled = !view.editable;
  }

  update(node: Node): boolean {
    if (node.type !== N.todo) return false;
    this.show(node);
    return true;
  }
  ignoreMutation(change: { target: globalThis.Node; type: string }): boolean { return !this.contentDOM.contains(change.target); }
  stopEvent(event: Event): boolean { return this.box.contains(event.target as globalThis.Node); }
}

/** A picture, then its caption. */
class PictureView implements NodeView {
  dom = document.createElement("figure");
  contentDOM = document.createElement("figcaption");
  private picture = document.createElement("img");
  private missing = document.createElement("div");
  private editable: boolean;

  constructor(node: Node, view: EditorView) {
    this.editable = view.editable;
    this.missing.className = "doc-picture-missing";
    this.missing.textContent = t("document.picture.missing");
    this.missing.contentEditable = "false";
    this.missing.hidden = true;
    this.picture.contentEditable = "false";
    this.picture.draggable = false;
    this.picture.addEventListener("error", () => { this.missing.hidden = false; this.picture.hidden = true; });
    this.dom.append(this.picture, this.missing, this.contentDOM);
    this.dom.dataset.blockType = "image";
    this.contentDOM.dir = "auto";
    this.update(node);
  }

  update(node: Node): boolean {
    if (node.type !== N.image) return false;
    const address = pictureAddress(node.attrs.attachment as string), width = node.attrs.width as number | null;
    if (this.picture.getAttribute("src") !== address) { this.missing.hidden = true; this.picture.hidden = false; this.picture.src = address; }
    this.picture.alt = node.textContent || t("document.type.image");
    this.picture.style.width = width ? `${width}%` : "";
    this.dom.dataset.documentBlock = String(node.attrs.id ?? "");
    if (this.editable && !node.content.size) this.contentDOM.dataset.hint = t("document.picture.caption");
    else delete this.contentDOM.dataset.hint;
    return true;
  }
  ignoreMutation(change: { target: globalThis.Node; type: string }): boolean { return !this.contentDOM.contains(change.target) || change.type === "attributes"; }
}

/** A formula or another piece the editor shows but does not take apart. React draws it into `dom`. */
export interface RawPiece { dom: HTMLElement; source: string }

export interface Places<T> { add(place: T): void; remove(place: T): void }

export function nodeViews(raw: Places<RawPiece>): Record<string, NodeViewConstructor> {
  return {
    image: (node, view) => new PictureView(node, view),
    todo: (node, view, getPos) => new TodoView(node, view, getPos),
    raw: (node) => {
      const dom = document.createElement("span");
      dom.className = "doc-raw";
      dom.contentEditable = "false";
      const piece = { dom, source: node.attrs.source as string };
      raw.add(piece);
      return { dom, ignoreMutation: () => true, destroy: () => raw.remove(piece) };
    },
  };
}

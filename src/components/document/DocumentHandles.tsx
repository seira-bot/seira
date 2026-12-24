import { GripVertical, Plus } from "lucide-react";
import type { Command, EditorState } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

import { t } from "@/lib/i18n";
import { dropBlock } from "./document-commands";
import { blockMenu } from "./DocumentTools";
import { scrollerOf } from "./document-floating";
import { InlineMenu } from "./InlineMenu";

/** The block whose line is at this height of the window, by the id it has in the editor. */
function blockAtHeight(view: EditorView, y: number): HTMLElement | null {
  const box = view.dom.getBoundingClientRect();
  for (const x of [box.left + box.width / 2, box.left + 8]) {
    for (const element of document.elementsFromPoint(x, y)) {
      const block = element.closest<HTMLElement>("[data-document-block]");
      if (block && block.parentElement === view.dom) return block;
    }
  }
  return null;
}
const pageOf = (view: EditorView) => view.dom.closest<HTMLElement>("[data-document-body]")!;
function placeOf(state: EditorState, id: string): number | null {
  let found: number | null = null;
  state.doc.forEach((node, pos) => { if (node.attrs.id === id) found = pos; });
  return found;
}

/** The two handles beside the line under the pointer: put something in after it, or drag it to another place. */
export function DocumentHandles({ view, state, run, onInsert }: { view: EditorView; state: EditorState; run(command: Command): void; onInsert(pos: number, button: HTMLElement): void }) {
  const [id, setId] = useState<string | null>(null);
  const [line, setLine] = useState<{ top: number; to: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const drag = useRef(false), dropped = useRef(false);
  const pos = id === null ? null : placeOf(state, id);

  useEffect(() => {
    const page = pageOf(view);
    const move = (event: PointerEvent) => {
      if (event.pointerType === "touch" || drag.current || root.current?.querySelector("[aria-expanded=true]")) return;
      const block = blockAtHeight(view, event.clientY);
      if (block) setId(block.dataset.documentBlock ?? null);
    };
    const leave = () => { if (!drag.current && !root.current?.querySelector("[aria-expanded=true]")) setId(null); };
    page.addEventListener("pointermove", move);
    page.addEventListener("pointerleave", leave);
    return () => { page.removeEventListener("pointermove", move); page.removeEventListener("pointerleave", leave); };
  }, [view]);

  useLayoutEffect(() => {
    const box = root.current, block = pos === null ? null : view.nodeDOM(pos);
    if (!box || !(block instanceof HTMLElement)) return;
    const style = getComputedStyle(block), page = pageOf(view).getBoundingClientRect();
    const first = Math.min(parseFloat(style.lineHeight) || 24, 40), pad = parseFloat(style.paddingTop) || 0;
    box.style.top = `${block.getBoundingClientRect().top - page.top + (block.tagName === "HR" ? -12 : pad + first / 2 - 12)}px`;
  });

  const target = (y: number): { top: number; to: number } | null => {
    const page = pageOf(view).getBoundingClientRect(), all = view.dom.getBoundingClientRect();
    const block = blockAtHeight(view, Math.max(all.top + 4, Math.min(y, all.bottom - 4)));
    const at = block && placeOf(view.state, block.dataset.documentBlock ?? "");
    if (!block || at === null) return null;
    const box = block.getBoundingClientRect(), after = y > box.top + box.height / 2;
    return { top: (after ? box.bottom : box.top) - page.top, to: at + (after ? view.state.doc.nodeAt(at)!.nodeSize : 0) };
  };
  const down = (event: ReactPointerEvent) => {
    dropped.current = false;
    if (event.button !== 0 || pos === null) return;
    const from = event.clientY, scroller = scrollerOf(view.dom), listening = new AbortController();
    let place: ReturnType<typeof target> = null;
    const move = (now: PointerEvent) => {
      if (!drag.current && Math.abs(now.clientY - from) < 5) return;
      drag.current = true;
      const box = scroller.getBoundingClientRect();
      if (now.clientY < box.top + 60) scroller.scrollBy(0, -12);
      else if (now.clientY > box.bottom - 40) scroller.scrollBy(0, 12);
      place = target(now.clientY);
      setLine(place);
    };
    const stop = (now: Event) => {
      listening.abort();
      if (!drag.current) return;
      if (now instanceof KeyboardEvent) { now.preventDefault(); now.stopPropagation(); }
      drag.current = false;
      dropped.current = true;
      setLine(null);
      const block = id === null ? null : placeOf(view.state, id);
      if (now.type === "pointerup" && place && block !== null) run(dropBlock(block, place.to));
    };
    const { signal } = listening;
    window.addEventListener("pointermove", move, { signal });
    window.addEventListener("pointerup", stop, { signal });
    window.addEventListener("pointercancel", stop, { signal });
    window.addEventListener("keydown", (now) => { if (now.key === "Escape") stop(now); }, { signal, capture: true });
  };

  return (
    <>
      <div ref={root} data-document-handles className="absolute start-0.5 z-[5] hidden items-center @min-[480px]:flex" style={pos === null ? { visibility: "hidden" } : undefined}>
        <button type="button" tabIndex={-1} aria-label={t("document.insertHere")} title={t("document.insertHere")} onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => { if (pos !== null) onInsert(pos, event.currentTarget); }} className="ui-icon-button h-6 w-6"><Plus size={16} aria-hidden /></button>
        <div onPointerDown={down} className="cursor-grab touch-none active:cursor-grabbing"
          onClickCapture={(event) => { if (dropped.current) { dropped.current = false; event.stopPropagation(); event.preventDefault(); } }}>
          <InlineMenu label={t("document.dragToMove")} items={pos === null ? [] : blockMenu(state, pos, run)}
            trigger={<span className="ui-icon-button h-6 w-6"><GripVertical size={16} aria-hidden /></span>} />
        </div>
      </div>
      {line && <div aria-hidden data-document-drop className="pointer-events-none absolute inset-x-6 z-10 h-0.5 -translate-y-1/2 rounded-full bg-accent @min-[480px]:inset-x-14" style={{ top: line.top }} />}
    </>
  );
}

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { Selection, TextSelection, type Command, type EditorState } from "prosemirror-state";
import { CellSelection } from "prosemirror-tables";
import { EditorView } from "prosemirror-view";

import type { DocumentState } from "../../../shared/document";
import { t } from "@/lib/i18n";
import { shortcutLetter } from "@/lib/keyboard-shortcuts";
import { ChatMarkdown } from "../ChatMarkdown";
import { useAskAboutPage } from "../page/use-page-ask";
import { clipboardSerializer, copiedText, pastedHtml, pastedBlocks, pastedText } from "./document-clipboard";
import { blockAt, insertBlock, instead, linkAt, selectedBlocks, setLink, slashKey } from "./document-commands";
import { Floating, type Spot } from "./document-floating";
import { insertItems, type InsertItem } from "./document-insert";
import { N, isBlank, isLine, isPlain } from "./document-schema";
import type { DocumentSession } from "./document-session";
import { cellAt } from "./document-tables";
import { documentDecorations, nodeViews, type KeptPlace, type Places, type RawPiece } from "./document-view";
import { DocumentHandles } from "./DocumentHandles";
import { DocumentInsertMenu, insertRowId } from "./DocumentInsertMenu";
import { DocumentKept } from "./DocumentKept";
import { DocumentLink, linkAddress } from "./DocumentLink";
import { DocumentStart } from "./DocumentStart";
import { DocumentTableTools } from "./DocumentTableTools";
import { DocumentFormatBar, DocumentTools } from "./DocumentTools";
import type { DocumentEditor } from "./use-document-editor";
import "./document-editor.css";

interface DocumentBodyProps {
  doc: DocumentState;
  editor: DocumentEditor;
  canWrite: boolean;
  /** Marks the blocks a bot changed after this change of the document. */
  since?: number;
  /** The saved blocks the selected text touches, each time that changes. None while there is only a cursor. */
  onSelection?(blockIds: string[]): void;
}

/** The page of a document: one text to read, or to write in with its tools around it. An empty one first asks what it should say. */
export function DocumentBody({ editor, ...props }: DocumentBodyProps) {
  const [begun, setBegun] = useState<string | null>(null);
  const { doc, canWrite } = props;
  if (canWrite && doc.blocks.length === 0 && begun !== doc.id && editor.session && isBlank(editor.session.state.doc)) return <DocumentStart doc={doc} onBlank={() => setBegun(doc.id)} />;
  return editor.session ? <Page key={editor.session.documentId} session={editor.session} {...props} /> : null;
}

const PICTURE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const pictureFiles = (data: DataTransfer | null) => [...data?.files ?? []].filter((file) => PICTURE_TYPES.includes(file.type));

const listed = <T,>(change: Dispatch<SetStateAction<readonly T[]>>): Places<T> => ({
  add: (place) => change((all) => [...all, place]),
  remove: (place) => change((all) => all.filter((one) => one !== place)),
});

type InsertAt = { from: "button"; spot: Spot; pos: number | null } | null;
type LinkAt = { from: number; to: number; href: string } | null;

function Page({ session, canWrite, since, onSelection }: Omit<DocumentBodyProps, "editor"> & { session: DocumentSession }) {
  const host = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<EditorView | null>(null);
  const [pieces, setPieces] = useState<readonly RawPiece[]>([]);
  const [keptPlaces, setKeptPlaces] = useState<readonly KeptPlace[]>([]);
  const [insert, setInsert] = useState<InsertAt>(null);
  const [active, setActive] = useState(0);
  const [link, setLinkAt] = useState<LinkAt>(null);
  const [focused, setFocused] = useState(false);
  const [pressing, setPressing] = useState(false);
  const { state } = session;
  const ask = useAskAboutPage();

  const slash = canWrite && focused ? slashKey.getState(state) ?? null : null;
  const query = insert ? "" : slash?.query ?? "";
  const items = useMemo(() => (insert || slash ? insertItems(query) : []), [insert !== null || slash !== null, query]);
  const row = Math.min(active, Math.max(0, items.length - 1));
  useEffect(() => setActive(0), [query, slash?.from, insert]);

  const run = (command: Command) => { session.run(command); view?.focus(); };
  const files = useRef<HTMLInputElement>(null), pictureAt = useRef("");
  const pick = (item: InsertItem) => {
    const { doc, selection } = session.state;
    if (item.key === "image") {
      if (!insert && slash) run(instead(slash.from, selection.from, (now, dispatch) => { dispatch?.(now.tr); return true; }));
      pictureAt.current = (blockAt(session.state, insert?.pos === null || !insert ? undefined : insert.pos + 1)?.node.attrs.id as string | undefined) ?? "";
      setInsert(null);
      return void files.current?.click();
    }
    if (insert) {
      const pos = insert.pos;
      const at = pos === null ? selection.to : pos + 1;
      const node = pos === null ? null : doc.nodeAt(pos);
      const there: Command = (now, dispatch) => {
        const tr = now.tr.setSelection(node && !node.isTextblock ? Selection.near(now.doc.resolve(pos! + node.nodeSize), -1) : TextSelection.near(now.doc.resolve(at)));
        return insertBlock(item.block)(now.apply(tr), dispatch);
      };
      setInsert(null);
      run(there);
    } else if (slash) run(instead(slash.from, selection.from, insertBlock(item.block)));
  };
  const openLink = () => {
    const { from, to, $from } = session.state.selection;
    if (!$from.parent.inlineContent || isPlain($from.parent)) return;
    setLinkAt(linkAt(session.state) ?? { from, to, href: "" });
  };

  const onKeyDown = (event: KeyboardEvent): boolean => {
    if (event.isComposing) return false;
    if (canWrite && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && shortcutLetter(event) === "k") {
      event.stopPropagation();
      openLink();
      return true;
    }
    if (!items.length) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") { setActive((row + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length); return true; }
    if (event.key === "Enter" || event.key === "Tab") { pick(items[row]!); return true; }
    if (event.key === "Escape") {
      event.stopPropagation();
      if (insert) setInsert(null);
      else session.dispatch(session.state.tr.setMeta(slashKey, "close"));
      return true;
    }
    if (insert && event.key.length === 1) setInsert(null);
    return false;
  };
  const keys = useRef(onKeyDown);
  keys.current = onKeyDown;

  const changed = useMemo(() => (since === undefined ? new Set<string>() : session.changedByBots(since)), [since, state.doc]);
  const shown = useRef({ canWrite, changed });
  shown.current = { canWrite, changed };
  const places = useRef(listed(setKeptPlaces));
  const decorations = (now: EditorState) => documentDecorations(now, shown.current, session.kept, places.current);

  useLayoutEffect(() => {
    const made = new EditorView(host.current!, {
      state: session.state,
      dispatchTransaction: session.dispatch,
      editable: () => shown.current.canWrite,
      attributes: { class: "doc-surface", "aria-label": t("document.text"), "aria-multiline": "true", role: "textbox" },
      nodeViews: nodeViews(listed(setPieces)),
      decorations,
      handleKeyDown: (_view, event) => keys.current(event),
      handleDOMEvents: {
        focus: () => { setFocused(true); return false; },
        blur: () => { setFocused(false); return false; },
        compositionend: () => { setTimeout(session.composed); return false; },
      },
      handleClick: (now, _pos, event) => {
        const anchor = event.target instanceof Element ? event.target.closest("a") : null;
        if (!anchor || !(event.metaKey || event.ctrlKey || !now.editable)) return false;
        window.open(anchor.href, "_blank", "noopener,noreferrer");
        return true;
      },
      handleDrop: (now, event, _slice, moved) => {
        const pictures = moved || !now.editable ? [] : pictureFiles(event.dataTransfer);
        const at = now.posAtCoords({ left: event.clientX, top: event.clientY });
        if (!pictures.length || !at) return false;
        event.preventDefault();
        void session.addPictures(pictures, blockAt(now.state, at.pos)?.node.attrs.id as string);
        return true;
      },
      handlePaste: (now, event) => {
        // Word and Excel put a picture of the copied text beside the text itself.
        const pictures = event.clipboardData?.getData("text/plain") ? [] : pictureFiles(event.clipboardData);
        if (pictures.length) { void session.addPictures(pictures, blockAt(now.state)?.node.attrs.id as string); return true; }
        const { from, to, empty, $from, $to } = now.state.selection;
        const address = empty || !$from.sameParent($to) || isPlain($from.parent) ? null : linkAddress(event.clipboardData?.getData("text/plain") ?? "");
        return address?.startsWith("http") ? setLink({ from, to }, address)(now.state, now.dispatch) : false;
      },
      clipboardSerializer,
      clipboardTextSerializer: copiedText,
      clipboardTextParser: (text, $context, plain) => pastedText(text, $context, plain),
      transformPastedHTML: pastedHtml,
      transformPasted: (slice) => pastedBlocks(slice, session.hasPicture),
    });
    const detach = session.attach({ show: (next) => made.updateState(next), composing: () => made.composing });
    setView(made);
    const busy = document.activeElement;
    if (shown.current.canWrite && isBlank(session.state.doc) && (!busy || busy === document.body || busy.tagName === "BUTTON")) made.focus();
    return () => { detach(); made.destroy(); setPieces([]); setKeptPlaces([]); setView(null); };
  }, [session]);

  useEffect(() => { view?.setProps({ editable: () => shown.current.canWrite, decorations }); }, [view, canWrite, changed, session.kept]);

  useEffect(() => {
    if (!view) return;
    const down = () => setPressing(true), up = () => setPressing(false);
    view.dom.addEventListener("pointerdown", down);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => { view.dom.removeEventListener("pointerdown", down); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up); };
  }, [view]);

  useEffect(() => {
    if (!insert) return;
    const away = (event: PointerEvent) => { if (!(event.target instanceof Element && event.target.closest("[data-document-insert]"))) setInsert(null); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [insert]);

  const menuRow = items.length ? insertRowId(items[row]!.key) : null;
  useEffect(() => {
    if (!view) return;
    for (const [name, value] of [["aria-activedescendant", menuRow], ["aria-controls", menuRow && "document-insert"]] as const) {
      if (value) view.dom.setAttribute(name, value);
      else view.dom.removeAttribute(name);
    }
  }, [view, menuRow]);

  const selected = onSelection && !state.selection.empty ? session.savedIds(selectedBlocks(state).map(({ node }) => node.attrs.id as string)).join() : "";
  const tell = useRef(onSelection);
  tell.current = onSelection;
  useEffect(() => { tell.current?.(selected ? selected.split(",") : []); }, [selected]);

  const spotOf = (from: number, to = from): Spot => {
    const start = view!.coordsAtPos(from, 1), end = view!.coordsAtPos(to, -1);
    return { left: start.top === end.top ? (start.left + end.left) / 2 : start.left, top: Math.min(start.top, end.top), bottom: Math.max(start.bottom, end.bottom) };
  };
  const spotUnder = (button: HTMLElement): Spot => { const box = button.getBoundingClientRect(); return { left: box.left, top: box.top, bottom: box.bottom }; };
  const { selection } = state;
  const inText = selection.$from.parent.inlineContent && !isPlain(selection.$from.parent);
  const inLink = focused && selection.empty && !link ? linkAt(state) : null;
  const picked = focused && !pressing && !link && !selection.empty && inText && (selection instanceof TextSelection || selection instanceof CellSelection);
  const cell = canWrite && !pressing ? cellAt(state) : null;
  const current = view?.state === state ? view : null;

  return (
    <div className="@container relative min-h-full">
      {canWrite && view && <DocumentTools uploading={session.uploading > 0} state={state} run={run} onLink={openLink} onInsert={(button) => { view.focus(); setInsert({ from: "button", spot: spotUnder(button), pos: null }); }} />}
      <div data-document-body className="relative mx-auto w-full max-w-[760px] px-6 pt-4 pb-24 @min-[480px]:px-14"
        onMouseDown={(event) => {
          if (!view || !canWrite || event.target !== event.currentTarget) return;
          event.preventDefault();
          if (event.clientY > view.dom.getBoundingClientRect().bottom) {
            const { doc } = session.state;
            if (!isLine(doc.lastChild!)) run((now, dispatch) => { const tr = now.tr.insert(now.doc.content.size, N.paragraph!.create()); dispatch?.(tr.setSelection(Selection.atEnd(tr.doc)).scrollIntoView()); return true; });
            else run((now, dispatch) => { dispatch?.(now.tr.setSelection(Selection.atEnd(now.doc)).scrollIntoView()); return true; });
          } else view.focus();
        }}>
        {canWrite && <input ref={files} type="file" accept={PICTURE_TYPES.join()} multiple hidden data-document-picture-file tabIndex={-1}
          onChange={(event) => { const list = [...event.target.files ?? []]; event.target.value = ""; view?.focus(); if (list.length) void session.addPictures(list, pictureAt.current); }} />}
        {!canWrite && isBlank(state.doc) && <p className="text-[14px] leading-5 text-ink-secondary">{t("document.empty")}</p>}
        <div ref={host} className="contents" />
        {pieces.map((piece, index) => createPortal(<ChatMarkdown text={piece.source} />, piece.dom, `${index}`))}
        {keptPlaces.map(({ dom, key }) => {
          const version = session.kept.find((one) => one.key === key);
          return version && createPortal(<DocumentKept version={version} onDismiss={() => { session.dismissKept(key); view?.focus(); }}
            {...(canWrite ? { onPutBack: () => { session.putBackKept(key); view?.focus(); } } : {})} />, dom, key);
        })}
        {current && canWrite && <DocumentHandles view={current} state={state} run={run} onInsert={(pos, button) => { current.focus(); setInsert({ from: "button", spot: spotUnder(button), pos }); }} />}
        {current && cell && <DocumentTableTools view={current} cell={cell} run={run} />}
        {current && canWrite && items.length > 0 && (
          <Floating spot={insert?.spot ?? spotOf(slash!.from)} side="below"><DocumentInsertMenu items={items} active={row} onActive={setActive} onPick={pick} /></Floating>
        )}
        {current && canWrite && picked && <Floating spot={spotOf(selection.from, selection.to)} side="above" center><DocumentFormatBar state={state} run={run} onLink={openLink} onAsk={ask} /></Floating>}
        {current && canWrite && (link ?? inLink) && (
          <Floating spot={spotOf((link ?? inLink)!.from, (link ?? inLink)!.to)} side="below">
            <DocumentLink key={`${(link ?? inLink)!.from}-${link !== null}`} href={(link ?? inLink)!.href} editing={link !== null} onEdit={openLink}
              onClose={() => { setLinkAt(null); current.focus(); }}
              onSave={(href) => { const at = link ?? inLink!; setLinkAt(null); run(setLink(at, href)); }} />
          </Floating>
        )}
      </div>
    </div>
  );
}

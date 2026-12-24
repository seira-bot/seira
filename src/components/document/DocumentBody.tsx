import { ArrowDown, ArrowUp, Check, MoreHorizontal, Plus, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

import { DOCUMENT_LIMITS, type DocumentBlock, type DocumentBlockContent, type DocumentState } from "../../../shared/document";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { ChatMarkdown } from "../ChatMarkdown";
import { InlineMenu, type InlineMenuItem } from "./InlineMenu";
import { isList, isText, listNumbers, shortcut, splitOps } from "./document-keys";
import type { DocumentEditor } from "./use-document-editor";

type Focus = { id: string; caret: number | "end" };

type TypeKey = "paragraph" | "heading1" | "heading2" | "heading3" | "bullet" | "numbered" | "todo" | "quote" | "code" | "divider" | "table";
const TEXT_STYLE: Partial<Record<TypeKey, string>> = {
  heading1: "text-[24px] leading-8 font-semibold",
  heading2: "text-[19px] leading-7 font-semibold",
  heading3: "text-[16px] leading-6 font-semibold",
  paragraph: "text-[15px] leading-6",
  bullet: "text-[15px] leading-6",
  numbered: "text-[15px] leading-6",
  todo: "text-[15px] leading-6",
  quote: "text-[15px] leading-6 italic text-ink-secondary",
  code: "font-mono text-[13px] leading-5",
};
const styleKey = (block: DocumentBlockContent): TypeKey => (block.type === "heading" ? `heading${block.level ?? 1}` : block.type);

const TURN_INTO: { key: TypeKey; set: DocumentBlockContent }[] = [
  { key: "paragraph", set: { type: "paragraph" } },
  { key: "heading1", set: { type: "heading", level: 1 } },
  { key: "heading2", set: { type: "heading", level: 2 } },
  { key: "heading3", set: { type: "heading", level: 3 } },
  { key: "bullet", set: { type: "bullet" } },
  { key: "numbered", set: { type: "numbered" } },
  { key: "todo", set: { type: "todo", checked: false } },
  { key: "quote", set: { type: "quote" } },
  { key: "code", set: { type: "code" } },
];
const ADD: { key: TypeKey; block: DocumentBlockContent }[] = [
  ...TURN_INTO.map(({ key, set }) => ({ key, block: { ...set, text: "" } })),
  { key: "divider", block: { type: "divider" } },
  { key: "table", block: { type: "table", rows: [["", ""], ["", ""]] } },
];

/** The blocks of a document. A person who may write edits one block at a time in place; the rest show as Markdown. */
export function DocumentBody({ doc, editor, canWrite }: { doc: DocumentState; editor: DocumentEditor; canWrite: boolean }) {
  const [focus, setFocus] = useState<Focus | null>(null);
  const blocks = editor.blocks(doc);
  const numbers = listNumbers(blocks);
  const textual = blocks.filter((block) => isText(block.type));
  // A new block that can't be saved is gone, its text back in the block before it. The caret follows in the same render,
  // so the next letter has a field.
  const madeFrom = useRef(new Map<string, string>());
  if (focus && !textual.some((block) => block.id === focus.id)) {
    let id: string | undefined = focus.id;
    while (id && !textual.some((block) => block.id === id)) id = madeFrom.current.get(id);
    setFocus(id ? { id, caret: "end" } : null);
  }

  const goTo = (id: string | undefined, caret: Focus["caret"]) => { if (id) setFocus({ id, caret }); };
  const neighbour = (id: string, step: -1 | 1) => textual[textual.findIndex((block) => block.id === id) + step]?.id;

  const writeIn = (id: string | undefined, from?: string) => {
    if (!id) return;
    if (from) madeFrom.current.set(id, from);
    setFocus({ id, caret: 0 });
  };
  const insert = (after: string | null | undefined, block: DocumentBlockContent) => {
    const change = editor.change([{ op: "insert", ...(after === undefined ? {} : { after }), block }]);
    if (isText(block.type)) writeIn(change.added[0], after ?? undefined);
  };

  const onKey = (block: DocumentBlock, event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    const field = event.currentTarget, text = field.value;
    const collapsed = field.selectionStart === field.selectionEnd, at = field.selectionStart;
    if (event.key === "Enter" && !event.shiftKey && block.type !== "code") {
      event.preventDefault();
      writeIn(editor.change(splitOps(block, text, at).ops).added[0], block.id);
      return;
    }
    if (event.key === "Backspace" && collapsed && at === 0) {
      if (block.type !== "paragraph") {
        event.preventDefault();
        editor.change([{ op: "update", id: block.id, set: { type: "paragraph" } }]);
        return;
      }
      const previous = blocks[blocks.findIndex((one) => one.id === block.id) - 1];
      if (!previous) return;
      event.preventDefault();
      if (isText(previous.type)) {
        const joined = editor.text(previous);
        editor.change([{ op: "update", id: previous.id, set: { text: joined + text } }, { op: "delete", id: block.id }]);
        setFocus({ id: previous.id, caret: joined.length });
      } else if (text === "") {
        const up = neighbour(block.id, -1);
        editor.change([{ op: "delete", id: block.id }]);
        goTo(up, "end");
      }
      return;
    }
    if (event.key === "Tab" && isList(block.type)) {
      event.preventDefault();
      const indent = Math.max(0, Math.min(4, (block.indent ?? 0) + (event.shiftKey ? -1 : 1)));
      if (indent !== (block.indent ?? 0)) editor.change([{ op: "update", id: block.id, set: { indent } }]);
      return;
    }
    if (event.key === "ArrowUp" && collapsed && !text.slice(0, at).includes("\n")) {
      const up = neighbour(block.id, -1);
      if (up) { event.preventDefault(); goTo(up, "end"); }
      return;
    }
    if (event.key === "ArrowDown" && collapsed && !text.slice(at).includes("\n")) {
      const down = neighbour(block.id, 1);
      if (down) { event.preventDefault(); goTo(down, 0); }
    }
  };

  const onType = (block: DocumentBlock, value: string) => {
    const turned = block.type === "paragraph" ? shortcut(value) : null;
    if (!turned) return editor.type(block.id, value.slice(0, DOCUMENT_LIMITS.text));
    editor.change([{ op: "update", id: block.id, set: { ...turned.set, text: turned.rest } }]);
    setFocus({ id: block.id, caret: 0 });
  };

  const menu = (block: DocumentBlock, index: number): InlineMenuItem[] => [
    ...(isText(block.type) ? [{
      key: "turn", label: t("document.block.turnInto"),
      submenu: TURN_INTO.map(({ key, set }) => ({
        key, label: t(`document.type.${key}`), checked: styleKey(block) === key,
        onSelect: () => editor.change([{ op: "update", id: block.id, set }]),
      })),
    }] : []),
    { key: "up", label: t("document.block.moveUp"), icon: <ArrowUp size={16} />, disabled: index === 0,
      onSelect: () => editor.change([{ op: "move", id: block.id, after: index > 1 ? blocks[index - 2]!.id : null }]) },
    { key: "down", label: t("document.block.moveDown"), icon: <ArrowDown size={16} />, disabled: index === blocks.length - 1,
      onSelect: () => editor.change([{ op: "move", id: block.id, after: blocks[index + 1]!.id }]) },
    { key: "delete", label: t("document.block.delete"), icon: <Trash2 size={16} />, danger: true, separatorBefore: true,
      onSelect: () => editor.change([{ op: "delete", id: block.id }]) },
  ];

  return (
    <div data-document-body className="mx-auto flex w-full max-w-[720px] flex-col gap-1 px-6 pt-2 pb-16 sm:px-10">
      {blocks.map((block, index) => (
        <div key={block.id} data-document-block={block.id} data-block-type={block.type}
          className="group relative flex items-start gap-1" style={{ paddingInlineStart: `${(block.indent ?? 0) * 24}px` }}>
          {canWrite && (
            <div className="-ms-8 flex w-7 shrink-0 justify-center pt-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 touch:opacity-100">
              <InlineMenu items={menu(block, index)} label={t("document.block.menu")} trigger={<span className="ui-icon-button h-6 w-6"><MoreHorizontal size={16} aria-hidden /></span>} />
            </div>
          )}
          <BlockMark block={block} number={numbers.get(block.id) ?? 1} canWrite={canWrite}
            onCheck={(checked) => editor.change([{ op: "update", id: block.id, set: { checked } }])} />
          <div className="min-w-0 flex-1">
            {block.type === "divider" && <hr className="my-3 border-hairline/60" />}
            {block.type === "table" && <TableBlock block={block} canWrite={canWrite} editor={editor} />}
            {isText(block.type) && (
              focus?.id === block.id && canWrite
                ? <BlockField block={block} value={editor.text(block)} focus={focus} onChange={(value) => onType(block, value)} onKey={(event) => onKey(block, event)}
                    onBlur={() => setFocus((was) => (was?.id === block.id ? null : was))} />
                : <BlockText block={block} text={editor.text(block)} onEdit={canWrite ? () => setFocus({ id: block.id, caret: "end" }) : undefined} />
            )}
          </div>
        </div>
      ))}
      {canWrite && (
        <div className="mt-2 flex">
          <InlineMenu label={t("document.addBlock")} items={ADD.map(({ key, block }) => ({ key, label: t(`document.type.${key}`), onSelect: () => insert(blocks.at(-1)?.id, block) }))}
            trigger={<span className="ui-button ui-button-sm text-ink-secondary"><Plus size={16} aria-hidden />{t("document.addBlock")}</span>} />
        </div>
      )}
      {!blocks.length && !canWrite && <p className="text-[14px] text-ink-secondary">{t("document.empty")}</p>}
    </div>
  );
}

function BlockMark({ block, number, canWrite, onCheck }: { block: DocumentBlock; number: number; canWrite: boolean; onCheck(checked: boolean): void }) {
  if (block.type === "bullet") return <span aria-hidden className="w-5 shrink-0 select-none pt-0.5 text-center text-[15px] leading-6 text-ink-secondary">•</span>;
  if (block.type === "numbered") return <span aria-hidden className="min-w-5 shrink-0 select-none pt-0.5 text-end text-[15px] leading-6 text-ink-secondary tabular-nums">{number}.</span>;
  if (block.type !== "todo") return null;
  return (
    <button type="button" role="checkbox" aria-checked={!!block.checked} aria-label={t("document.todo.done")} disabled={!canWrite} onClick={() => onCheck(!block.checked)}
      className={cn("mt-1 flex h-4 w-4 shrink-0 items-center justify-center rounded border", block.checked ? "border-accent bg-accent text-on-accent" : "border-hairline bg-panel")}>
      {block.checked && <Check size={12} aria-hidden />}
    </button>
  );
}

function BlockText({ block, text, onEdit }: { block: DocumentBlock; text: string; onEdit: (() => void) | undefined }) {
  const style = TEXT_STYLE[styleKey(block)] ?? TEXT_STYLE.paragraph;
  const done = block.type === "todo" && block.checked ? "text-ink-secondary line-through" : "";
  const body = block.type === "code"
    ? <pre className="overflow-x-auto whitespace-pre-wrap break-words">{text || " "}</pre>
    : text ? <div className="[&_p]:m-0"><ChatMarkdown text={text} /></div> : <span className="text-ink-tertiary">{onEdit ? t("document.block.placeholder") : " "}</span>;
  const frame = block.type === "code" ? "rounded-lg bg-inset px-3 py-2" : block.type === "quote" ? "border-s-2 border-hairline ps-3" : "";
  return (
    <div dir="auto" data-block-text className={cn(style, done, frame, "min-h-6 py-0.5 text-ink", onEdit && "cursor-text")}
      onClick={(event) => { if (onEdit && !(event.target instanceof HTMLElement && event.target.closest("a"))) onEdit(); }}>
      {body}
    </div>
  );
}

function BlockField({ block, value, focus, onChange, onKey, onBlur }: {
  block: DocumentBlock; value: string; focus: Focus;
  onChange(value: string): void; onKey(event: KeyboardEvent<HTMLTextAreaElement>): void; onBlur(): void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const field = ref.current;
    if (!field) return;
    field.focus({ preventScroll: false });
    const at = focus.caret === "end" ? field.value.length : Math.min(focus.caret, field.value.length);
    field.setSelectionRange(at, at);
    // Only when the caret is asked to move, not on every keystroke.
  }, [focus]);
  const style = TEXT_STYLE[styleKey(block)] ?? TEXT_STYLE.paragraph;
  const frame = block.type === "code" ? "rounded-lg bg-inset px-3 py-2" : block.type === "quote" ? "border-s-2 border-hairline ps-3" : "";
  return (
    <textarea ref={ref} dir="auto" rows={1} value={value} spellCheck={block.type !== "code"} aria-label={t(`document.type.${styleKey(block)}`)}
      placeholder={block.type === "paragraph" ? t("document.block.placeholder") : ""}
      onChange={(event) => onChange(event.target.value)} onKeyDown={onKey} onBlur={onBlur}
      className={cn(style, frame, "block min-h-6 w-full resize-none bg-transparent py-0.5 text-ink outline-none [field-sizing:content] placeholder:text-ink-tertiary")} />
  );
}

function TableBlock({ block, canWrite, editor }: { block: DocumentBlock; canWrite: boolean; editor: DocumentEditor }) {
  const [rows, setRows] = useState(block.rows ?? []);
  // The table's seq when the person began to change it: a save says it saw that, so a newer change is not written over.
  const [from, setFrom] = useState<number | null>(null);
  useEffect(() => { if (from === null) setRows(block.rows ?? []); }, [block.rows, from]);
  const save = (next: string[][]) => {
    const seen = from ?? block.seq;
    setFrom(null);
    editor.change([{ op: "update", id: block.id, seen, set: { rows: next } }]);
  };
  const columns = rows[0]?.length ?? 0;
  const L = DOCUMENT_LIMITS;
  return (
    <div className="my-1 flex flex-col gap-1">
      <div className="overflow-x-auto rounded-lg border border-hairline/60">
        <table className="w-full border-collapse text-[14px] leading-5">
          <tbody>
            {rows.map((row, r) => (
              <tr key={r} className={r === 0 ? "bg-raised font-semibold" : "border-t border-hairline/40"}>
                {row.map((cell, c) => (
                  <td key={c} className="min-w-[96px] border-s border-hairline/40 p-0 first:border-s-0">
                    {canWrite
                      ? <input value={cell} dir="auto" maxLength={L.cell} aria-label={t("document.table.cell", { row: r + 1, column: c + 1 })}
                          onChange={(event) => { setFrom((was) => was ?? block.seq); setRows(rows.map((one, i) => (i === r ? one.map((value, j) => (j === c ? event.target.value : value)) : one))); }}
                          onBlur={() => { if (from !== null) save(rows); }}
                          className="w-full bg-transparent px-2.5 py-1.5 text-ink outline-none focus:bg-ink/[0.04]" />
                      : <div dir="auto" className="px-2.5 py-1.5 text-ink">{cell}</div>}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {canWrite && (
        <div className="flex gap-1">
          <button type="button" className="ui-chip" disabled={rows.length >= L.tableRows} onClick={() => save([...rows, Array.from({ length: columns }, () => "")])}>
            <Plus size={14} aria-hidden />{t("document.table.addRow")}
          </button>
          <button type="button" className="ui-chip" disabled={columns >= L.tableColumns} onClick={() => save(rows.map((row) => [...row, ""]))}>
            <Plus size={14} aria-hidden />{t("document.table.addColumn")}
          </button>
        </div>
      )}
    </div>
  );
}

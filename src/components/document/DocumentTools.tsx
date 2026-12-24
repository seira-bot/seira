import { ArrowDown, ArrowUp, Bold, CheckSquare, ChevronDown, Code, CopyPlus, Italic, Link, List, ListOrdered, MessageCircle, MoreHorizontal, Plus, Strikethrough, Trash2, type LucideIcon } from "lucide-react";
import type { Command, EditorState } from "prosemirror-state";

import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { isMacPlatform } from "@/lib/keyboard-shortcuts";
import { InlineMenu, type InlineMenuItem } from "./InlineMenu";
import { blockAt, deleteBlock, duplicateBlock, hasMark, linkAt, moveBlock, selectedBlocks, setPictureWidth, toggle, turnInto } from "./document-commands";
import { TURN_INTO, type TypeKey } from "./document-insert";
import { M, N, isLine, isPlain } from "./document-schema";

export interface ToolsProps { state: EditorState; run(command: Command): void; onLink(): void }

/** The one type all selected blocks have, or null when they differ. */
export function typeKey(state: EditorState): TypeKey | null {
  const keys = new Set(selectedBlocks(state).map(({ node }) => (node.type === N.heading ? `heading${String(node.attrs.level)}` : node.type.name) as TypeKey));
  return keys.size === 1 ? [...keys][0]! : null;
}

const keys = (letters: string, shift = false) => (isMacPlatform() ? `${shift ? "⇧" : ""}⌘${letters}` : `Ctrl+${shift ? "Shift+" : ""}${letters}`);

function Tool({ icon: Icon, label, hint, on, disabled, onClick }: { icon: LucideIcon; label: string; hint?: string; on?: boolean; disabled?: boolean; onClick(): void }) {
  return (
    <button type="button" aria-label={label} title={hint ? `${label} (${hint})` : label} {...(on === undefined ? {} : { "aria-pressed": on })} disabled={disabled}
      onMouseDown={(event) => event.preventDefault()} onClick={onClick} className={cn("ui-icon-button", on && "bg-ink/[0.08] text-ink")}>
      <Icon size={16} aria-hidden />
    </button>
  );
}
const Line = () => <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-hairline/60" />;

function TypeMenu({ state, run }: Pick<ToolsProps, "state" | "run">) {
  const key = typeKey(state);
  const text = selectedBlocks(state).some(({ node }) => isLine(node));
  if (!text) return <button type="button" disabled className="ui-button ui-button-sm">{t("document.textType")}<ChevronDown size={14} aria-hidden /></button>;
  return (
    <InlineMenu label={t("document.textType")} items={TURN_INTO.filter((one) => one.key !== "heading3" || key === "heading3").map((one) => ({
      key: one.key, label: t(`document.type.${one.key}`), checked: key === one.key, onSelect: () => { if (key !== one.key) run(turnInto(one.block)); },
    }))}
      trigger={<span className="ui-button ui-button-sm" onMouseDown={(event) => event.preventDefault()}>{key ? t(`document.type.${key}`) : t("document.textType")}<ChevronDown size={14} aria-hidden /></span>} />
  );
}

function MarkTools({ state, run, onLink, code }: ToolsProps & { code?: boolean }) {
  const off = isPlain(state.selection.$from.parent) || !state.selection.$from.parent.inlineContent;
  return (
    <>
      <Tool icon={Bold} label={t("document.bold")} hint={keys("B")} on={hasMark(state, M.bold!)} disabled={off} onClick={() => run(toggle(M.bold!))} />
      <Tool icon={Italic} label={t("document.italic")} hint={keys("I")} on={hasMark(state, M.italic!)} disabled={off} onClick={() => run(toggle(M.italic!))} />
      <Tool icon={Strikethrough} label={t("document.strike")} hint={keys("X", true)} on={hasMark(state, M.strike!)} disabled={off} onClick={() => run(toggle(M.strike!))} />
      {code && <Tool icon={Code} label={t("document.inlineCode")} hint={keys("E")} on={hasMark(state, M.mono!)} disabled={off} onClick={() => run(toggle(M.mono!))} />}
      <Tool icon={Link} label={t("document.link")} hint={keys("K")} on={linkAt(state) !== null} disabled={off} onClick={onLink} />
    </>
  );
}

const PICTURE_SIZES = [{ key: "original", width: null }, { key: "small", width: 33 }, { key: "medium", width: 66 }, { key: "full", width: 100 }] as const;

export function blockMenu(state: EditorState, pos: number, run: (command: Command) => void): InlineMenuItem[] {
  const index = state.doc.resolve(pos).index(0);
  const node = state.doc.nodeAt(pos), width = node?.type === N.image ? (node.attrs.width as number | null) : undefined;
  return [
    ...(width === undefined ? [] : PICTURE_SIZES.map((size): InlineMenuItem => ({ key: size.key, label: t(`document.picture.${size.key}`), checked: width === size.width, onSelect: () => run(setPictureWidth(pos, size.width)) }))),
    { key: "up", label: t("document.block.moveUp"), icon: <ArrowUp size={16} />, disabled: index === 0, separatorBefore: width !== undefined, onSelect: () => run(moveBlock(pos, -1)) },
    { key: "down", label: t("document.block.moveDown"), icon: <ArrowDown size={16} />, disabled: index === state.doc.childCount - 1, onSelect: () => run(moveBlock(pos, 1)) },
    { key: "copy", label: t("document.block.duplicate"), icon: <CopyPlus size={16} />, onSelect: () => run(duplicateBlock(pos)) },
    { key: "delete", label: t("document.block.delete"), icon: <Trash2 size={16} />, danger: true, separatorBefore: true, onSelect: () => run(deleteBlock(pos)) },
  ];
}

/** The row of tools over the page. */
export function DocumentTools({ onInsert, uploading, ...props }: ToolsProps & { uploading: boolean; onInsert(button: HTMLElement): void }) {
  const { state, run } = props, key = typeKey(state), here = blockAt(state);
  return (
    <div role="toolbar" aria-label={t("document.tools")} data-document-tools className="sticky top-0 z-10 flex flex-wrap items-center gap-0.5 border-b border-hairline/40 bg-panel px-4 py-1.5">
      <TypeMenu state={state} run={run} />
      <Line />
      <MarkTools {...props} />
      <Line />
      <Tool icon={List} label={t("document.type.bullet")} on={key === "bullet"} onClick={() => run(turnInto({ type: "bullet" }))} />
      <Tool icon={ListOrdered} label={t("document.type.numbered")} on={key === "numbered"} onClick={() => run(turnInto({ type: "numbered" }))} />
      <Tool icon={CheckSquare} label={t("document.type.todo")} on={key === "todo"} onClick={() => run(turnInto({ type: "todo" }))} />
      <Line />
      <button type="button" aria-haspopup="listbox" onMouseDown={(event) => event.preventDefault()} onClick={(event) => onInsert(event.currentTarget)} className="ui-button ui-button-sm">
        <Plus size={16} aria-hidden />{t("document.insert")}
      </button>
      {here && <InlineMenu label={t("document.block.menu")} trigger={<span className="ui-icon-button"><MoreHorizontal size={16} aria-hidden /></span>} items={blockMenu(state, here.pos, run)} />}
      <span role="status" className="ms-1 text-[12px] text-ink-secondary">{uploading ? t("document.picture.adding") : ""}</span>
    </div>
  );
}

/** The tools over selected text. */
export function DocumentFormatBar({ onAsk, ...props }: ToolsProps & { onAsk(): void }) {
  return (
    <div role="toolbar" aria-label={t("document.format")} data-document-format className="popover-surface flex items-center gap-0.5 rounded-[var(--radius-menu)] border border-hairline/50 bg-menu p-1 shadow-lg">
      {props.state.selection.$from.depth === 1 && <><TypeMenu state={props.state} run={props.run} /><Line /></>}
      <MarkTools {...props} code />
      <Line />
      <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={onAsk} className="ui-button ui-button-sm shrink-0"><MessageCircle size={16} aria-hidden />{t("document.askBot")}</button>
    </div>
  );
}

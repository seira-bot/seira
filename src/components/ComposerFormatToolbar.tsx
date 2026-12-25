import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type RefObject } from "react";
import { Bold, Code, Italic, Link, List, SquareCode, TextQuote, type LucideIcon } from "lucide-react";

import { cn } from "@/lib/cn";
import { composerFormatKeys, formatMessageBox, type ComposerFormat, type ComposerFormatEdit } from "@/lib/composer-format";
import { t } from "@/lib/i18n";
import { isMacPlatform } from "@/lib/keyboard-shortcuts";
import { ui } from "@/lib/ui-anchor";
import type { LocaleKey } from "@/locales";
import { caretPoint } from "./EmojiMenu";
import { ELEVATED_FLOAT } from "./elevated";
import { MENU_SHEET } from "./menu-recipe";

const BUTTON: Record<ComposerFormat, { Icon: LucideIcon; label: LocaleKey }> = {
  bold: { Icon: Bold, label: "composer.format.bold" },
  italic: { Icon: Italic, label: "composer.format.italic" },
  link: { Icon: Link, label: "composer.format.link" },
  list: { Icon: List, label: "composer.format.list" },
  quote: { Icon: TextQuote, label: "composer.format.quote" },
  code: { Icon: Code, label: "composer.format.code" },
  codeBlock: { Icon: SquareCode, label: "composer.format.codeBlock" },
};

/** The toolbar's order: how the words look, how the lines start, then code. */
const GROUPS: readonly (readonly ComposerFormat[])[] = [["bold", "italic", "link"], ["list", "quote"], ["code", "codeBlock"]];
const ORDER = GROUPS.flat();
const GAP = 8;

/** Keeps the focus and the selection in the message box while a mouse or a finger presses a button. */
const keepFocus = (event: { preventDefault(): void }) => event.preventDefault();

export interface FormatSelection {
  /** Where the selected text starts and ends; null while nothing is selected or the toolbar was closed. */
  range: { start: number; end: number } | null;
  /** Closes the toolbar until the selection changes. */
  dismiss: () => void;
  barRef: RefObject<HTMLDivElement | null>;
}

/** Follows the text selected in the message box. A drag shows nothing until the pointer is up. */
export function useFormatSelection(inputRef: RefObject<HTMLTextAreaElement | null>, text: string): FormatSelection {
  const [range, setRange] = useState<{ start: number; end: number } | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const dismissed = useRef<string | null>(null);
  const pressing = useRef(false);
  const read = useCallback(() => {
    const input = inputRef.current;
    const active = document.activeElement;
    if (!input || pressing.current || barRef.current?.contains(active)) return;
    const { selectionStart: start, selectionEnd: end } = input;
    const chosen = active === input && start !== end && input.value.slice(start, end).trim() !== "";
    const key = `${start}:${end}`;
    if (!chosen || dismissed.current !== key) dismissed.current = null;
    setRange((current) => !chosen || dismissed.current === key ? null : current?.start === start && current.end === end ? current : { start, end });
  }, [inputRef]);
  useEffect(() => {
    const down = (event: PointerEvent) => { pressing.current = event.target === inputRef.current; };
    const up = () => {
      if (!pressing.current) return;
      pressing.current = false;
      // The browser settles a click that clears a selection after the pointer is up.
      requestAnimationFrame(read);
    };
    document.addEventListener("selectionchange", read);
    document.addEventListener("select", read, true);
    document.addEventListener("focusin", read);
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("pointerup", up, true);
    document.addEventListener("pointercancel", up, true);
    return () => {
      document.removeEventListener("selectionchange", read);
      document.removeEventListener("select", read, true);
      document.removeEventListener("focusin", read);
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointerup", up, true);
      document.removeEventListener("pointercancel", up, true);
    };
  }, [inputRef, read]);
  // New text moves or drops the selection without an event of its own in some browsers.
  useEffect(read, [text, read]);
  const dismiss = () => {
    if (range) dismissed.current = `${range.start}:${range.end}`;
    setRange(null);
  };
  return { range, dismiss, barRef };
}

/** The format buttons over the selected text, one Tab stop with arrow keys inside. `dock` puts them in a row of their own
 * under a one-row message box, clear of the phone's own selection menu. */
export function FormatToolbar({ selection, inputRef, text, onEdit, disabled, dock }: {
  selection: FormatSelection;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  text: string;
  onEdit: (edit: ComposerFormatEdit) => void;
  disabled: boolean;
  dock: boolean;
}) {
  const { range, dismiss, barRef } = selection;
  const mac = isMacPlatform();
  const [stop, setStop] = useState<ComposerFormat>("bold");
  const [place, setPlace] = useState<{ left: number; bottom: number } | null>(null);
  /** While an input method has unfinished text, a press takes the focus: that ends the composition before the format. */
  const composing = useRef(false);
  useEffect(() => {
    const input = inputRef.current;
    if (!range || !input) return;
    const begin = () => { composing.current = true; };
    const finish = () => { composing.current = false; };
    input.addEventListener("compositionstart", begin);
    input.addEventListener("compositionend", finish);
    return () => { finish(); input.removeEventListener("compositionstart", begin); input.removeEventListener("compositionend", finish); };
  }, [range, inputRef]);
  useLayoutEffect(() => {
    const input = inputRef.current;
    const bar = barRef.current;
    const frame = bar?.offsetParent?.getBoundingClientRect();
    if (dock || !range || !input || !bar || !frame) return;
    const box = input.getBoundingClientRect();
    const at = caretPoint(input, range.start);
    // Words scrolled out above keep the toolbar at the top of the field.
    const top = Math.min(Math.max(at.y, box.top), box.bottom);
    setPlace({ left: Math.max(0, Math.min(at.x - frame.left, frame.width - bar.offsetWidth)), bottom: frame.bottom - top + GAP });
  }, [dock, range, text, inputRef, barRef]);
  if (!range) return null;
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
      inputRef.current?.focus();
      return;
    }
    const list = [...(barRef.current?.querySelectorAll("button") ?? [])];
    const at = list.indexOf(event.target as HTMLButtonElement);
    const next = event.key === "ArrowRight" ? (at + 1) % list.length
      : event.key === "ArrowLeft" ? (at - 1 + list.length) % list.length
        : event.key === "Home" ? 0 : event.key === "End" ? list.length - 1 : -1;
    if (at < 0 || next < 0) return;
    event.preventDefault();
    setStop(ORDER[next]!);
    list[next]!.focus();
  };
  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const to = event.relatedTarget;
    if (to instanceof Node && (to === inputRef.current || event.currentTarget.contains(to))) return;
    dismiss();
  };
  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label={t("composer.format.toolbar")}
      data-ui={ui("composer.format")}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
      style={dock ? undefined : { left: place?.left ?? 0, bottom: place?.bottom ?? 0, visibility: place ? undefined : "hidden" }}
      className={dock ? cn("flex basis-full items-center justify-between rounded-full px-1", ELEVATED_FLOAT) : cn(MENU_SHEET, "absolute z-20 flex-row items-center gap-0.5 rounded-full p-1")}
    >
      {GROUPS.map((group, index) => (
        <div key={group[0]} className={dock ? "contents" : "flex items-center gap-0.5"}>
          {index > 0 && !dock && <span aria-hidden="true" className="mx-1 h-4 w-px bg-hairline/50" />}
          {group.map((format) => {
            const { Icon, label } = BUTTON[format];
            const keys = composerFormatKeys(format, mac);
            const name = t(label);
            return (
              <button
                key={format}
                type="button"
                tabIndex={format === stop ? 0 : -1}
                disabled={disabled}
                aria-label={name}
                aria-keyshortcuts={keys?.aria}
                title={keys ? `${name} (${keys.label})` : name}
                onMouseDown={(event) => { if (!composing.current) keepFocus(event); }}
                onClick={() => {
                  setStop(format);
                  if (inputRef.current && !composing.current) formatMessageBox(inputRef.current, text, format, onEdit);
                }}
                className={cn(
                  "flex items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink active:bg-ink/[0.08] disabled:pointer-events-none disabled:opacity-50",
                  dock ? "h-10 min-w-0 max-w-11 flex-1" : "size-7 shrink-0 touch:size-10",
                )}
              >
                <Icon size={16} aria-hidden="true" />
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

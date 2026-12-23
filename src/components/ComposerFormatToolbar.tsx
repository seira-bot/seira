import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Bold, CaseSensitive, Code, Italic, Link, List, SquareCode, TextQuote, type LucideIcon } from "lucide-react";

import { cn } from "@/lib/cn";
import { COMPOSER_FORMATS, composerFormatKeys, formatMessageBox, type ComposerFormat, type ComposerFormatEdit } from "@/lib/composer-format";
import { setFormatToolbarOpen, useFormatToolbarOpen } from "@/lib/format-toolbar-preference";
import { t } from "@/lib/i18n";
import { isMacPlatform } from "@/lib/keyboard-shortcuts";
import { ui } from "@/lib/ui-anchor";
import type { LocaleKey } from "@/locales";
import { SIMPLE_CONTROL } from "./composer-simple";
import { ELEVATED_FLOAT } from "./elevated";

const BUTTON: Record<ComposerFormat, { Icon: LucideIcon; label: LocaleKey }> = {
  bold: { Icon: Bold, label: "composer.format.bold" },
  italic: { Icon: Italic, label: "composer.format.italic" },
  code: { Icon: Code, label: "composer.format.code" },
  codeBlock: { Icon: SquareCode, label: "composer.format.codeBlock" },
  quote: { Icon: TextQuote, label: "composer.format.quote" },
  list: { Icon: List, label: "composer.format.list" },
  link: { Icon: Link, label: "composer.format.link" },
};

/** Keeps the focus and the selection in the message box while a mouse or a finger presses a button. */
const keepFocus = (event: { preventDefault(): void }) => event.preventDefault();

/** The `Aa` button of the message box: opens and closes the format toolbar, whose element is `controls`. */
export function FormatToolbarButton({ controls }: { controls: string }) {
  const open = useFormatToolbarOpen();
  return (
    <button
      type="button"
      data-ui={ui("composer.format")}
      aria-label={t("composer.format.toolbar")}
      title={t("composer.format.toolbar")}
      aria-expanded={open}
      aria-controls={open ? controls : undefined}
      onMouseDown={keepFocus}
      onClick={() => setFormatToolbarOpen(!open)}
      className={cn("flex shrink-0 items-center justify-center transition-colors", SIMPLE_CONTROL, open && "bg-ink/[0.09] text-ink")}
    >
      <CaseSensitive size={18} aria-hidden="true" />
    </button>
  );
}

/** The format buttons, one Tab stop with arrow keys inside. `dock` is the row of its own under a one-row composer. */
export function FormatToolbar({ id, inputRef, text, onEdit, disabled, dock }: {
  id: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  text: string;
  onEdit: (edit: ComposerFormatEdit) => void;
  disabled: boolean;
  dock: boolean;
}) {
  const open = useFormatToolbarOpen();
  const mac = isMacPlatform();
  const ref = useRef<HTMLDivElement>(null);
  const [stop, setStop] = useState<ComposerFormat>("bold");
  /** While an input method has unfinished text, a press takes the focus: that ends the composition before the format. */
  const composing = useRef(false);
  useEffect(() => {
    const input = inputRef.current;
    if (!open || !input) return;
    const begin = () => { composing.current = true; };
    const finish = () => { composing.current = false; };
    input.addEventListener("compositionstart", begin);
    input.addEventListener("compositionend", finish);
    return () => { finish(); input.removeEventListener("compositionstart", begin); input.removeEventListener("compositionend", finish); };
  }, [open, inputRef]);
  if (!open) return null;
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = [...(ref.current?.querySelectorAll("button") ?? [])];
    const at = list.indexOf(event.target as HTMLButtonElement);
    const next = event.key === "ArrowRight" ? (at + 1) % list.length
      : event.key === "ArrowLeft" ? (at - 1 + list.length) % list.length
        : event.key === "Home" ? 0 : event.key === "End" ? list.length - 1 : -1;
    if (at < 0 || next < 0) return;
    event.preventDefault();
    setStop(COMPOSER_FORMATS[next]!);
    list[next]!.focus();
  };
  return (
    <div
      ref={ref}
      id={id}
      role="toolbar"
      aria-label={t("composer.format.toolbar")}
      onKeyDown={onKeyDown}
      className={dock ? cn("flex basis-full justify-between rounded-full px-1", ELEVATED_FLOAT) : "col-span-2 -ms-1.5 mb-1 flex items-center gap-0.5"}
    >
      {COMPOSER_FORMATS.map((format) => {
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
  );
}

import { Check, ChevronDown, Copy, Sparkles, Trash2 } from "lucide-react";
import type { Ref } from "react";

import { WHITEBOARD_FILLS, WHITEBOARD_INKS } from "../../../shared/whiteboard-palette";
import type { WhiteboardElement, WhiteboardTextSize } from "../../../shared/whiteboard";
import { t } from "@/lib/i18n";
import { useAskAboutPage } from "../page/use-page-ask";
import { SidebarPopoverMenu } from "../SidebarPopoverMenu";
import { fillCss, inkCss, resizeText } from "./whiteboard-model";
import type { WhiteboardEditor } from "./use-whiteboard-undo";
import { WhiteboardSwatch } from "./WhiteboardSwatch";

const SIZES: readonly WhiteboardTextSize[] = ["s", "m", "l", "xl"];

/** The value every element shares, or null when they differ. */
function shared<T>(values: readonly T[]): T | null {
  return values.length > 0 && values.every((one) => one === values[0]) ? values[0]! : null;
}

/** What a person can change on the selected elements: colour, text size, copy and delete. The canvas places it. */
export function WhiteboardStyleBar({ ref, elements, editing, askName, editor, onSelect }: {
  ref: Ref<HTMLDivElement>;
  elements: readonly WhiteboardElement[];
  editing: boolean;
  askName?: string;
  editor: WhiteboardEditor;
  onSelect: (ids: string[]) => void;
}) {
  const askAbout = useAskAboutPage();
  const filled = elements.flatMap((el) => (el.type === "sticky" ? [{ id: el.id, key: "color", value: el.color }] : el.type === "shape" ? [{ id: el.id, key: "fill", value: el.fill ?? "white" }] : []));
  const inked = filled.length > 0 ? [] : elements.flatMap((el) => (el.type === "text" || el.type === "arrow" || el.type === "stroke" ? [{ id: el.id, value: el.color ?? "ink" }] : []));
  const sized = elements.flatMap((el) => ((el.type === "sticky" && el.size) || el.type === "shape" || el.type === "text" ? [{ el, value: el.size ?? "m" }] : []));
  const fill = shared(filled.map((one) => one.value));
  const ink = shared(inked.map((one) => one.value));
  const size = shared(sized.map((one) => one.value));
  const fills = elements.some((el) => el.type === "shape") ? WHITEBOARD_FILLS : WHITEBOARD_FILLS.filter((one) => one !== "white");
  const ids = elements.map((el) => el.id);
  const line = <span aria-hidden className="mx-1 h-5 w-px shrink-0 bg-hairline" />;
  const stay = editing ? undefined : (event: { preventDefault(): void }) => event.preventDefault();
  return (
    <div ref={ref} role="toolbar" aria-label={t("whiteboard.style")} data-wb-ui data-wb-style
      className="popover-surface absolute left-0 top-0 z-[1] flex cursor-default items-center rounded-xl p-1" style={{ visibility: "hidden" }}>
      {askName !== undefined && (
        <>
          <button type="button" data-wb-ask onClick={askAbout} className="flex h-8 min-w-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-[13px] font-medium text-accent hover:bg-ink/[0.06] focus-visible:outline-2 focus-visible:outline-accent">
            <Sparkles size={16} aria-hidden className="shrink-0" /><span className="max-w-32 truncate">{t("whiteboard.askBot", { bot: askName })}</span>
          </button>
          {line}
        </>
      )}
      {filled.length > 0 && (
        <div role="group" aria-label={t("whiteboard.color")} className="flex items-center">
          {fills.map((one) => (
            <WhiteboardSwatch key={one} name={t(`whiteboard.fill.${one}`)} color={fillCss(one)} chosen={fill === one}
              onPick={() => editor.patch(filled.filter((item) => item.value !== one).map((item) => ({ id: item.id, set: { [item.key]: one } })))} />
          ))}
        </div>
      )}
      {inked.length > 0 && (
        <div role="group" aria-label={t("whiteboard.color")} className="flex items-center">
          {WHITEBOARD_INKS.map((one) => (
            <WhiteboardSwatch key={one} name={t(`whiteboard.ink.${one}`)} color={inkCss(one)} chosen={ink === one}
              onPick={() => editor.patch(inked.filter((item) => item.value !== one).map((item) => ({ id: item.id, set: { color: one } })))} />
          ))}
        </div>
      )}
      {sized.length > 0 && (
        <>
          {line}
          <SidebarPopoverMenu
            items={SIZES.map((one) => ({
              key: one, label: t(`whiteboard.size.${one}`), checked: size === one, trailing: size === one ? <Check size={16} aria-hidden /> : undefined,
              onSelect: () => editor.patch(sized.filter((item) => item.value !== one).map((item) => ({ id: item.el.id, set: resizeText(item.el, one) }))),
            }))}
            ariaLabel={t("whiteboard.size")} placement="below" align="end" triggerClassName="flex shrink-0" triggerTitle={t("whiteboard.size")}
            renderTrigger={() => (
              <span className="flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-[13px] text-ink hover:bg-ink/[0.06]">
                {size === null ? t("whiteboard.size.mixed") : t(`whiteboard.size.${size}`)}<ChevronDown size={16} aria-hidden />
              </span>
            )} />
        </>
      )}
      {(filled.length > 0 || inked.length > 0) && line}
      <button type="button" data-wb-duplicate aria-label={t("whiteboard.duplicate")} title={t("whiteboard.duplicate")} onMouseDown={stay}
        onClick={() => onSelect(editor.duplicate(ids))} className="ui-icon-button shrink-0"><Copy size={16} aria-hidden /></button>
      <button type="button" data-wb-delete aria-label={t("whiteboard.delete")} title={t("whiteboard.delete")} onMouseDown={stay}
        onClick={() => { editor.remove(ids); onSelect([]); }} className="ui-icon-button shrink-0"><Trash2 size={16} aria-hidden /></button>
    </div>
  );
}

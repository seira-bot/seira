import { CheckSquare, Code, Heading1, Heading2, Image, List, ListOrdered, Minus, Quote, Table, type LucideIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { MENU_LABEL, MENU_META, MENU_ROW, MENU_SHEET } from "../menu-recipe";
import type { InsertItem, TypeKey } from "./document-insert";

const ICONS: Partial<Record<TypeKey, LucideIcon>> = {
  heading1: Heading1, heading2: Heading2, bullet: List, numbered: ListOrdered, todo: CheckSquare, table: Table, image: Image, quote: Quote, code: Code, divider: Minus,
};
export const insertRowId = (key: string) => `document-insert-${key}`;

/** What can go into the page. The caret stays in the text, so the arrow keys and Enter come from the editor. */
export function DocumentInsertMenu({ items, active, onActive, onPick }: { items: readonly InsertItem[]; active: number; onActive(index: number): void; onPick(item: InsertItem): void }) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { list.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" }); }, [active]);
  return (
    <div ref={list} role="listbox" id="document-insert" aria-label={t("document.insert")} data-document-insert onMouseDown={(event) => event.preventDefault()}
      className={cn(MENU_SHEET, "max-h-[352px] w-[240px] gap-0 overflow-y-auto")}>
      {items.map((item, index) => {
        const Icon = ICONS[item.key];
        return (
          <div key={item.key} role="presentation" className="contents">
            {items[index - 1]?.group !== item.group && <div role="presentation" className={MENU_LABEL}>{t(`document.insert.${item.group}`)}</div>}
            <button type="button" role="option" tabIndex={-1} id={insertRowId(item.key)} aria-selected={index === active} onMouseMove={() => { if (index !== active) onActive(index); }}
              onClick={() => onPick(item)} className={cn(MENU_ROW, index === active && "bg-ink/[0.06]")}>
              {Icon && <Icon size={16} aria-hidden className="shrink-0 text-ink-secondary" />}
              <span className="min-w-0 flex-1 truncate">{t(`document.type.${item.key}`)}</span>
              {item.sign && <span aria-hidden className={cn(MENU_META, "font-mono")}>{item.sign}</span>}
            </button>
          </div>
        );
      })}
    </div>
  );
}

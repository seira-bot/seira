import { ListFilter } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { SheetFilter } from "./use-sheet-filter";

const LISTED = 200;

/** Picks which values of one column show. `column` is its letter, `col` its number. */
export function SheetFilterMenu({ filter, col, column, open, onOpen }: { filter: SheetFilter; col: number; column: string; open: boolean; onOpen: (open: boolean) => void }) {
  const [search, setSearch] = useState("");
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return void setSearch("");
    const away = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) onOpen(false); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open, onOpen]);
  const wanted = search.trim().toLowerCase();
  const values = open ? filter.valuesOf(col) : [];
  const found = wanted ? values.filter(({ text }) => text.toLowerCase().includes(wanted)) : values;
  const texts = found.map(({ text }) => text);
  const label = t("sheet.filter.column", { column });
  return (
    <div ref={root} className="relative" onKeyDown={(event) => { if (event.key === "Escape" && open) { event.stopPropagation(); onOpen(false); } }}>
      <button type="button" aria-haspopup="dialog" aria-expanded={open} aria-label={t("sheet.filter")} title={t("sheet.filter")} onClick={() => onOpen(!open)}
        className={cn("ui-icon-button", filter.has(col) && "bg-accent/15 text-ink")}><ListFilter size={16} aria-hidden /></button>
      {open && (
        <div role="dialog" aria-label={label} data-sheet-filter className="absolute start-0 top-full z-20 mt-1 flex w-64 flex-col gap-2 rounded-xl border border-hairline/60 bg-panel p-3 shadow-lg">
          <div className="text-[13px] font-semibold text-ink">{label}</div>
          <input autoFocus value={search} onChange={(event) => setSearch(event.target.value)} placeholder={t("sheet.filter.search")} aria-label={t("sheet.filter.search")} dir="auto"
            className="rounded-lg bg-ink/[0.06] px-2.5 py-1.5 text-[13px] text-ink outline-none placeholder:text-ink-tertiary" />
          <div className="flex gap-2">
            <button type="button" className="ui-button ui-button-sm" disabled={!found.some(({ shown }) => !shown)} onClick={() => filter.show(col, texts, true)}>{t("sheet.filter.all")}</button>
            <button type="button" className="ui-button ui-button-sm" disabled={!found.some(({ shown }) => shown)} onClick={() => filter.show(col, texts, false)}>{t("sheet.filter.none")}</button>
          </div>
          {found.length === 0 ? <div className="text-[13px] text-ink-secondary">{t("sheet.filter.empty")}</div> : (
            <div className="-mx-1 flex max-h-64 flex-col overflow-y-auto">
              {found.slice(0, LISTED).map(({ text, count, shown }) => (
                <label key={text} className="flex cursor-pointer items-center gap-2 rounded-lg px-1 py-1 text-[13px] leading-5 text-ink hover:bg-ink/[0.06]">
                  <input type="checkbox" checked={shown} onChange={() => filter.show(col, [text], !shown)} className="accent-accent" />
                  <span className={cn("min-w-0 flex-1 truncate", text === "" && "text-ink-secondary")} dir="auto">{text === "" ? t("sheet.filter.blank") : text}</span>
                  <span className="tabular-nums text-ink-tertiary">{count}</span>
                </label>
              ))}
              {found.length > LISTED && <div className="px-1 py-1 text-[13px] text-ink-secondary">{t("sheet.filter.more", { count: found.length - LISTED })}</div>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

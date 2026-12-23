import { Check, ChevronRight } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { cn } from "@/lib/cn";

export interface InlineMenuItem {
  key: string;
  label: string;
  icon?: ReactNode;
  checked?: boolean;
  disabled?: boolean;
  danger?: boolean;
  separatorBefore?: boolean;
  submenu?: InlineMenuItem[];
  onSelect?: () => void;
}

/** A small menu that opens beside its button inside the document's scrolling body, so it scrolls with its block. */
export function InlineMenu({ items, label, trigger, align = "start" }: { items: InlineMenuItem[]; label: string; trigger: ReactNode; align?: "start" | "end" }) {
  const [open, setOpen] = useState(false);
  const [sub, setSub] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  useEffect(() => { if (!open) setSub(null); }, [open]);

  const shown = sub ? items.find((item) => item.key === sub)?.submenu ?? [] : items;
  const pick = (item: InlineMenuItem) => {
    if (item.disabled) return;
    if (item.submenu) return setSub(item.key);
    setOpen(false);
    item.onSelect?.();
  };

  return (
    <div ref={root} className="relative" onKeyDown={(event) => {
      if (event.key !== "Escape" || !open) return;
      event.stopPropagation();
      if (sub) setSub(null);
      else setOpen(false);
    }}>
      <button type="button" aria-haspopup="menu" aria-expanded={open} aria-label={label} title={label} onClick={() => setOpen((was) => !was)} className="flex">{trigger}</button>
      {open && (
        <div role="menu" aria-label={label} className={cn("absolute top-full z-20 mt-1 flex min-w-[180px] flex-col rounded-xl border border-hairline/60 bg-panel p-1 shadow-lg", align === "end" ? "end-0" : "start-0")}>
          {shown.map((item) => (
            <div key={item.key}>
              {item.separatorBefore && <div role="separator" className="my-1 h-px bg-hairline/40" />}
              <button type="button" role={item.checked === undefined ? "menuitem" : "menuitemradio"} {...(item.checked === undefined ? {} : { "aria-checked": item.checked })}
                disabled={item.disabled} onClick={() => pick(item)} autoFocus={item === shown[0]}
                className={cn("flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-start text-[13px] leading-5 hover:bg-ink/[0.06] focus:bg-ink/[0.06] focus:outline-none disabled:opacity-40",
                  item.danger ? "text-danger" : "text-ink")}>
                {item.icon && <span aria-hidden className="flex w-4 shrink-0 justify-center">{item.icon}</span>}
                <span className="flex-1">{item.label}</span>
                {item.checked && <Check size={14} aria-hidden />}
                {item.submenu && <ChevronRight size={14} aria-hidden className="rtl:rotate-180" />}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

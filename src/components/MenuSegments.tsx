import { useId } from "react";
import { cn } from "@/lib/cn";

export interface MenuSegment {
  key: string;
  label: string;
  checked: boolean;
  onSelect: () => void;
}

/** One choice of a few drawn side by side inside a menu: a `group` of `menuitemradio`, never a `radiogroup`, which a
 * `menu` may not hold. ←/→ move between the choices, and Enter or Space picks one. */
export function MenuSegments({ name, help, segments, onPick }: {
  name: string;
  help?: string;
  segments: readonly MenuSegment[];
  onPick: (segment: MenuSegment, element: HTMLElement) => void;
}) {
  const helpId = useId();
  return (
    <div role="group" aria-label={name} aria-describedby={help ? helpId : undefined} data-menu-segments="" className="flex flex-col gap-1 px-2 pb-1 pt-0.5">
      <span aria-hidden="true" className="text-[12px] font-medium leading-4 text-ink-secondary">{name}</span>
      <div className="flex min-w-0 gap-0.5 rounded-lg bg-ink/[0.05] p-0.5">
        {segments.map((segment) => (
          <button
            key={segment.key}
            type="button"
            role="menuitemradio"
            aria-checked={segment.checked}
            tabIndex={-1}
            data-menu-key={segment.key}
            data-menu-segment=""
            onClick={(event) => onPick(segment, event.currentTarget)}
            className={cn(
              "min-h-8 min-w-0 flex-1 truncate rounded-md px-1.5 text-[13px] leading-[18px] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus",
              segment.checked ? "bg-menu font-medium text-ink shadow-sm" : "text-ink-secondary hover:bg-menu-hover hover:text-ink",
            )}
          >
            {segment.label}
          </button>
        ))}
      </div>
      {help && <span id={helpId} className="sr-only">{help}</span>}
    </div>
  );
}

/** The menu's arrow-key stops: every row, and one stop for each set of segments (the focused one, else the checked one). */
export function menuStops(rows: readonly HTMLElement[]): HTMLElement[] {
  const focused = typeof document === "undefined" ? null : document.activeElement;
  return rows.filter((row) => {
    if (!row.hasAttribute("data-menu-segment")) return true;
    const group = row.closest("[data-menu-segments]");
    const siblings = rows.filter((other) => other.closest("[data-menu-segments]") === group);
    const stop = siblings.find((other) => other === focused) ?? siblings.find((other) => other.getAttribute("aria-checked") === "true") ?? siblings[0];
    return row === stop;
  });
}

/** ←/→ on a segment: the next or previous one in its set, wrapping. Null for any other key or row. */
export function segmentStep(key: string, row: HTMLElement | null, rtl: boolean): HTMLElement | null {
  if (!row?.hasAttribute("data-menu-segment") || (key !== "ArrowLeft" && key !== "ArrowRight")) return null;
  const set = [...(row.closest("[data-menu-segments]")?.querySelectorAll<HTMLElement>("[data-menu-segment]:not(:disabled)") ?? [])];
  const step = (key === "ArrowRight") !== rtl ? 1 : -1;
  return set[(set.indexOf(row) + step + set.length) % set.length] ?? null;
}

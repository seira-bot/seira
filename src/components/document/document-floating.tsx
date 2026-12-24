import { useLayoutEffect, useRef, type ReactNode } from "react";

export interface Spot { left: number; top: number; bottom: number }

const GAP = 6;

/** Something small that floats at a place in the page: inside its width, and on the side of the line that has room. */
export function Floating({ spot, side, center, children }: { spot: Spot; side: "above" | "below"; center?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = ref.current, page = box?.offsetParent;
    if (!box || !page) return;
    const bounds = page.getBoundingClientRect(), size = box.getBoundingClientRect();
    const scroller = scrollerOf(page).getBoundingClientRect();
    const above = spot.top - GAP - size.height, below = spot.bottom + GAP;
    const fitsAbove = above >= scroller.top + 44, fitsBelow = below + size.height <= scroller.bottom - 4;
    const top = side === "above" ? (fitsAbove || !fitsBelow ? above : below) : (fitsBelow || !fitsAbove ? below : above);
    const left = Math.max(bounds.left + 8, Math.min(spot.left - (center ? size.width / 2 : 0), bounds.right - 8 - size.width));
    box.style.top = `${top - bounds.top}px`;
    box.style.left = `${left - bounds.left}px`;
    box.style.visibility = "visible";
  });
  return <div ref={ref} className="absolute z-20" style={{ visibility: "hidden" }}>{children}</div>;
}

export function scrollerOf(element: Element): Element {
  for (let one: Element | null = element; one; one = one.parentElement) if (/auto|scroll/.test(getComputedStyle(one).overflowY)) return one;
  return document.documentElement;
}

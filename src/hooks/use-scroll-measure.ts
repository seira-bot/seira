import { useEffect, type RefObject } from "react";

/** Where the glass bar over a chat's scroller ends, and the chat starts to be readable, in window coordinates. */
export function readableTop(scroller: HTMLElement): number {
  const frame = scroller.parentElement;
  const glassTop = frame ? Number.parseFloat(getComputedStyle(frame).getPropertyValue("--glass-top")) || 0 : 0;
  return scroller.getBoundingClientRect().top + glassTop;
}

/** Runs `measure` at most once a frame: now, after a scroll, and when the scroller or its content changes size. */
export function useScrollMeasure(
  scrollRef: RefObject<HTMLElement | null>,
  measure: (scroller: HTMLElement) => void,
  onScroll?: () => void,
): void {
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let frame = 0;
    const schedule = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        measure(scroller);
      });
    };
    const scrolled = () => {
      schedule();
      onScroll?.();
    };
    scroller.addEventListener("scroll", scrolled, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    observer?.observe(scroller);
    const content = scroller.firstElementChild;
    if (content) observer?.observe(content);
    schedule();
    return () => {
      scroller.removeEventListener("scroll", scrolled);
      observer?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [scrollRef, measure, onScroll]);
}

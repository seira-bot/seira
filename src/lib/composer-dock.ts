import { createContext, useLayoutEffect, useState, type RefObject } from "react";

export const TRANSCRIPT_END_GAP = "1.5rem";

const FALLBACK_COMPOSER_PX = 64;

export function transcriptEndPad(composerHeightPx: number, coverPx = 0): string {
  const height = Number.isFinite(composerHeightPx)
    ? Math.max(0, Math.ceil(composerHeightPx))
    : FALLBACK_COMPOSER_PX;
  const cover = Number.isFinite(coverPx) ? Math.max(0, Math.ceil(coverPx)) : 0;
  return cover
    ? `calc(${height}px + ${cover}px + ${TRANSCRIPT_END_GAP})`
    : `calc(${height}px + ${TRANSCRIPT_END_GAP})`;
}

/** How far the composer's fade band reaches above the dock: it paints over the transcript's last row. */
export function coverAbove(dock: Pick<DOMRect, "top">, fade: Pick<DOMRect, "top"> | undefined): number {
  if (!fade) return 0;
  return Math.max(0, dock.top - fade.top);
}

export function messageBoxHeight(dock: Pick<DOMRect, "bottom">, box: Pick<DOMRect, "top"> | undefined): number {
  return box ? Math.max(0, dock.bottom - box.top) : 0;
}

export function useComposerDockPad(ref: RefObject<HTMLElement | null>) {
  const [height, setHeight] = useState(0);
  const [box, setBox] = useState(0);
  const [cover, setCover] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const apply = () => {
      const dock = el.getBoundingClientRect();
      setHeight(dock.height);
      // The open page's chip lies above the message box and belongs to it: a page over the chat leaves both free.
      setBox(messageBoxHeight(dock, el.querySelector("[data-open-page-chip], [data-look=composer]")?.getBoundingClientRect()));
      setCover(coverAbove(dock, el.querySelector("[data-composer-fade]")?.getBoundingClientRect()));
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  const measured = height > 0 ? height : FALLBACK_COMPOSER_PX;
  return { pad: transcriptEndPad(measured, cover), height: measured, box: box > 0 ? box : measured };
}

/** True inside a narrow pane, such as the fork panel: the composer draws as one row with every tool under the plus. */
export const OneRowComposer = createContext(false);

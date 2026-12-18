import { useEffect, useState, type CSSProperties } from "react";

/** The part of the page that the on-screen keyboard leaves visible, as `--visible-top` and `--visible-height`. iOS Safari draws
 * the keyboard over a fixed element instead of shrinking the page, so a full-screen sheet sizes itself from these to stay above it. */
export function useVisibleViewport(): CSSProperties | undefined {
  const [box, setBox] = useState<{ top: number; height: number } | null>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () => setBox({ top: viewport.offsetTop, height: viewport.height });
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
    };
  }, []);
  return box ? ({ "--visible-top": `${box.top}px`, "--visible-height": `${box.height}px` } as CSSProperties) : undefined;
}

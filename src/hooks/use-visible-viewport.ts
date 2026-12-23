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

/** Less than this much hidden is a browser's own toolbar, not a keyboard. */
const KEYBOARD_MIN = 120;

/**
 * Sizes the app to the part of the page above the on-screen keyboard, in a browser that draws the keyboard over the
 * page and ignores `interactive-widget` (iOS Safari). Undefined while no keyboard covers the page, or while the person
 * has zoomed in, which shrinks the visual viewport too.
 */
export function useAboveKeyboard(enabled: boolean): CSSProperties | undefined {
  const [box, setBox] = useState<{ top: number; height: number } | null>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!enabled || !viewport) return;
    const update = () => {
      const covered = Math.abs(viewport.scale - 1) < 0.01 && window.innerHeight - viewport.height > KEYBOARD_MIN;
      setBox((before) => {
        if (!covered) return null;
        return before?.top === viewport.offsetTop && before.height === viewport.height ? before : { top: viewport.offsetTop, height: viewport.height };
      });
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      setBox(null);
    };
  }, [enabled]);
  if (!box) return undefined;
  return {
    "--visible-height": `${box.height}px`,
    position: "fixed", top: box.top, left: 0, right: 0, height: box.height,
    paddingTop: "env(safe-area-inset-top, 0px)", paddingLeft: "env(safe-area-inset-left, 0px)", paddingRight: "env(safe-area-inset-right, 0px)",
  } as CSSProperties;
}

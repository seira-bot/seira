import { useLayoutEffect, useRef, type RefObject } from "react";

/** A scroll box that opens again where `place` says it was. A box that already holds the focus stays at the focus. */
export function useKeptScroll(place: RefObject<number>) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (element && !element.contains(document.activeElement)) element.scrollTop = place.current;
  }, [place]);
  return { ref: box, onScroll: () => { if (box.current) place.current = box.current.scrollTop; } };
}

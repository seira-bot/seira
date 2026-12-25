import { useEffect, useRef, useState } from "react";

let pendingBack: ReturnType<typeof setTimeout> | undefined;
let depthAfterClose = 0;

const sheetDepth = (): number => (window.history.state?.seiraSheet ? window.history.state.seiraSheetDepth ?? 1 : 0);

/** The sheet's own history entry: Back closes the sheet first. A remount in the same tick keeps the entry. While its
 * sheet closes the entry is marked "closing", so a step opened by that same tap takes the entry's place.
 * `level` is 2 for a sheet over another one: Back closes the upper one first, and both can close at once. A sheet that
 * opens on a deeper entry, which a reload or Forward left without its sheet, goes back to the entry of its own level. */
export function useSheetHistory(onClose: () => void, level = 1) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    clearTimeout(pendingBack);
    if (sheetDepth() < level) window.history.pushState({ ...window.history.state, seiraSheet: true, seiraSheetDepth: level }, "");
    else window.history.replaceState({ ...window.history.state, seiraSheet: true }, "");
    if (sheetDepth() > level) pendingBack = setTimeout(() => window.history.go(level - sheetDepth()), 0);
    const onPop = () => { if (sheetDepth() < level) close.current(); };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      if (sheetDepth() < level) return;
      const closing = window.history.state.seiraSheet === "closing";
      depthAfterClose = closing ? Math.min(depthAfterClose, level - 1) : level - 1;
      window.history.replaceState({ ...window.history.state, seiraSheet: "closing" }, "");
      clearTimeout(pendingBack);
      pendingBack = setTimeout(() => { if (window.history.state?.seiraSheet === "closing") window.history.go(depthAfterClose - sheetDepth()); }, 0);
    };
  }, [level]);
}

/** The element a sheet is portaled into, a child of <body> so that the rest of the page can be inert. */
export function useSheetHost(name: string): HTMLElement {
  const [host] = useState(() => {
    const element = document.createElement("div");
    element.setAttribute(name, "");
    return element;
  });
  useEffect(() => {
    document.body.append(host);
    return () => host.remove();
  }, [host]);
  return host;
}

/** Everything outside the sheet is inert while it is open, and focus goes back to what `opener` finds. */
export function useModal(host: HTMLElement, opener: () => HTMLElement | null) {
  const find = useRef(opener);
  useEffect(() => {
    const back = find.current();
    const made = Array.from(document.body.children).filter((el): el is HTMLElement => el instanceof HTMLElement && el !== host && !el.inert);
    for (const el of made) el.inert = true;
    return () => {
      for (const el of made) el.inert = false;
      if (back?.isConnected) back.focus();
    };
  }, [host]);
}

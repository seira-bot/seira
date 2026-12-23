import { useEffect, useRef, useState } from "react";

let pendingBack: ReturnType<typeof setTimeout> | undefined;

/** The sheet's own history entry: Back closes the sheet first. A remount in the same tick keeps the entry. While its
 * sheet closes the entry is marked "closing", so a step opened by that same tap takes the entry's place. */
export function useSheetHistory(onClose: () => void) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    clearTimeout(pendingBack);
    const mark = (value: true | "closing", push: boolean) =>
      window.history[push ? "pushState" : "replaceState"]({ ...window.history.state, seiraSheet: value }, "");
    mark(true, !window.history.state?.seiraSheet);
    const onPop = () => { if (!window.history.state?.seiraSheet) close.current(); };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      if (!window.history.state?.seiraSheet) return;
      mark("closing", false);
      pendingBack = setTimeout(() => { if (window.history.state?.seiraSheet === "closing") window.history.back(); }, 0);
    };
  }, []);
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

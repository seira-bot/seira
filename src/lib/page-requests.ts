import { useEffect, useRef } from "react";

export type PageRequestKind = "new-group" | "new-todo" | "new-automation" | "new-workflow" | "add-mcp" | "toggle-sidebar";

export const PENDING_REQUEST_MS = 5000;

const listeners = new Map<PageRequestKind, Set<() => void>>();
const pending = new Map<PageRequestKind, number>();

export function requestPage(kind: PageRequestKind, now: number = Date.now()): void {
  const live = listeners.get(kind);
  if (live?.size) {
    for (const listener of Array.from(live)) listener();
    return;
  }
  pending.set(kind, now);
}

export function usePageRequest(kind: PageRequestKind, handler: () => void): void {
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => {
    const listener = () => latest.current();
    let set = listeners.get(kind);
    if (!set) listeners.set(kind, (set = new Set()));
    set.add(listener);
    const at = pending.get(kind);
    pending.delete(kind);
    if (at !== undefined && Date.now() - at <= PENDING_REQUEST_MS) listener();
    return () => {
      set.delete(listener);
    };
  }, [kind]);
}

export function clearPageRequests(): void {
  pending.clear();
}

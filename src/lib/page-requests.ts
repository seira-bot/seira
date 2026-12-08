import { useEffect, useRef } from "react";

export type PageRequestKind = "new-group" | "new-todo" | "new-automation" | "new-workflow" | "add-mcp" | "toggle-sidebar";

export const PENDING_REQUEST_MS = 5000;

const listeners = new Map<PageRequestKind, Set<() => void>>();
const pending = new Map<PageRequestKind, number>();

/** Tells the screen that owns the request to act. A screen that is not mounted yet takes the request when it mounts. */
export function requestPage(kind: PageRequestKind, now: number = Date.now()): void {
  const live = listeners.get(kind);
  if (live?.size) {
    for (const listener of Array.from(live)) listener();
    return;
  }
  pending.set(kind, now);
}

/** The screen's side: runs `handler` for each request, and once at mount for a request that came a moment before. */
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

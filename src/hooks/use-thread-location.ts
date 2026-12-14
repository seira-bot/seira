import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openChatLink } from "@/components/ThreadRefs";
import { threadLinkFromSearch } from "@/lib/thread-refs";
import type { Action, AppState } from "@/state/store";

interface ThreadPosition {
  trail: string;
  index: number;
}

interface ThreadBounds extends ThreadPosition {
  last: number;
}

export interface ThreadHistoryControls {
  canGoBack: boolean;
  canGoForward: boolean;
  back(): void;
  forward(): void;
}

const HISTORY_KEY = "seira.threadHistory";

function readPosition(): ThreadPosition | null {
  const position = window.history.state?.seiraThreadPosition;
  return typeof position?.trail === "string" && Number.isSafeInteger(position.index) && position.index >= 0 ? position : null;
}

function readBounds(position = readPosition()): ThreadBounds | null {
  if (!position) return null;
  let last = position.index;
  try {
    const saved = JSON.parse(sessionStorage.getItem(HISTORY_KEY) ?? "null");
    if (saved?.trail === position.trail && Number.isSafeInteger(saved.last)) last = Math.max(last, saved.last);
  } catch { /* Storage can be unavailable in private browser sessions. */ }
  return { ...position, last };
}

function saveBounds(bounds: ThreadBounds) {
  try {
    sessionStorage.setItem(HISTORY_KEY, JSON.stringify({ trail: bounds.trail, last: bounds.last }));
  } catch { /* Storage can be unavailable in private browser sessions. */ }
}

function readAddress() {
  return { link: threadLinkFromSearch(window.location.search) };
}

export function useThreadLocation(state: AppState, dispatch: (action: Action) => void, threadsShown: boolean): ThreadHistoryControls {
  const [address, setAddress] = useState<ReturnType<typeof readAddress> | null>(readAddress);
  const [bounds, setBounds] = useState(readBounds);
  const boundsRef = useRef(bounds);
  const traversing = useRef(false);
  const recordBounds = useCallback((next: ThreadBounds | null) => {
    boundsRef.current = next;
    setBounds(next);
  }, []);
  const replace = useRef(true);
  const handled = useRef<typeof address>(null);
  const owner = state.groups.find((group) => group.id === state.selectedId) ?? state.bots.find((bot) => bot.id === state.selectedId);
  const { id, threadId, switchingTo } = owner ?? {};
  const { activeView, hydrated } = state;

  useEffect(() => {
    const restore = () => {
      traversing.current = false;
      const position = readPosition();
      const previous = boundsRef.current;
      recordBounds(position && previous?.trail === position.trail ? { ...position, last: previous.last } : readBounds(position));
      setAddress(readAddress());
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [recordBounds]);

  useEffect(() => {
    if (!hydrated || !address || handled.current === address) return;
    handled.current = address;
    setAddress(null);
    replace.current = true;
    if (!address.link) return;
    openChatLink(dispatch, address.link, state, threadsShown);
  }, [address, state, hydrated, threadsShown, dispatch]);

  useEffect(() => {
    if (!hydrated || address || activeView !== "chat" || !id || !threadId || switchingTo) return;
    const update = replace.current ? "replaceState" : "pushState";
    replace.current = false;
    const url = new URL(window.location.href);
    const sameThread = url.searchParams.get("bot") === id && url.searchParams.get("thread") === threadId;
    const position = readPosition();
    if (sameThread && position) return;
    const previous = boundsRef.current;
    const push = update === "pushState" && !sameThread && previous !== null;
    const next: ThreadBounds = previous
      ? { ...previous, index: previous.index + (push ? 1 : 0), last: push ? previous.index + 1 : previous.last }
      : { trail: `${Date.now()}-${Math.random()}`, index: 0, last: 0 };
    url.searchParams.set("bot", id);
    url.searchParams.set("thread", threadId);
    window.history[push ? "pushState" : "replaceState"]({
      ...window.history.state,
      seiraThreadPosition: { trail: next.trail, index: next.index },
    }, "", url);
    saveBounds(next);
    recordBounds(next);
  }, [address, hydrated, activeView, id, threadId, switchingTo, recordBounds]);

  const canGoBack = Boolean(bounds && bounds.index > 0);
  const canGoForward = Boolean(bounds && bounds.index < bounds.last);
  const traverse = useCallback((direction: "back" | "forward") => {
    const current = boundsRef.current;
    if (!current || traversing.current || (direction === "back" ? current.index <= 0 : current.index >= current.last)) return;
    traversing.current = true;
    window.history[direction]();
  }, []);
  return useMemo(() => ({
    canGoBack,
    canGoForward,
    back: () => traverse("back"),
    forward: () => traverse("forward"),
  }), [canGoBack, canGoForward, traverse]);
}

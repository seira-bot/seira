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

type Pane = "owners" | "threads" | "chat";

function readPane(): Pane {
  const pane = window.history.state?.seiraPane;
  if (pane === "owners" || pane === "threads" || pane === "chat") return pane;
  return threadLinkFromSearch(window.location.search) ? "chat" : "owners";
}

function readAddress() {
  return { link: threadLinkFromSearch(window.location.search) };
}

export function useThreadLocation(
  state: AppState,
  dispatch: (action: Action) => void,
  threadsShown: boolean,
  narrow = false,
  lists: Pick<AppState, "bots" | "groups"> = state,
) {
  const [pane, setPane] = useState(readPane);
  const paneRef = useRef(pane);
  paneRef.current = pane;
  const openChat = useCallback(() => setPane("chat"), []);
  const openOwners = useCallback(() => setPane("owners"), []);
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
  const { activeView, hydrated, revealThread } = state;
  const lastReveal = useRef(revealThread?.nonce);
  const revealPending = useRef(false);

  useEffect(() => {
    const restore = () => {
      traversing.current = false;
      const position = readPosition();
      const previous = boundsRef.current;
      // Opening or closing Panel's phone sheet moves through an entry of the same step.
      if (position && previous?.trail === position.trail && previous.index === position.index && readPane() === paneRef.current) return;
      recordBounds(position && previous?.trail === position.trail ? { ...position, last: previous.last } : readBounds(position));
      setPane(readPane());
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
    // A reveal made while the thread is still switching is kept until the switch ends.
    if (revealThread?.nonce !== lastReveal.current) revealPending.current = true;
    lastReveal.current = revealThread?.nonce;
    if (!hydrated || address || activeView !== "chat" || !id || !threadId || switchingTo) return;
    const requested = revealPending.current && revealThread?.threadId === threadId;
    revealPending.current = false;
    const update = replace.current ? "replaceState" : "pushState";
    replace.current = false;
    const url = new URL(window.location.href);
    const sameOwner = url.searchParams.get("bot") === id;
    const sameThread = sameOwner && url.searchParams.get("thread") === threadId;
    const position = readPosition();
    const current: Pane | undefined = window.history.state?.seiraPane;
    const changed = !sameThread && update === "pushState";
    // History restoration also reveals the row. Keep the pane saved in that entry.
    const openRequested = requested && update === "pushState";
    const target = narrow ? (changed || openRequested || (!current && sameThread && position) ? "chat" : pane) : undefined;
    if (sameThread && position && current === target) return;
    let previous = boundsRef.current;
    url.searchParams.set("bot", id);
    url.searchParams.set("thread", threadId);
    const write = (level: Pane | undefined, push: boolean) => {
      const index = (previous?.index ?? 0) + Number(push);
      const next = {
        trail: previous?.trail ?? `${Date.now()}-${Math.random()}`,
        index,
        last: push ? index : previous?.last ?? 0,
      };
      const inPlaceOfSheet = push && window.history.state?.seiraSheet === "closing";
      window.history[push && !inPlaceOfSheet ? "pushState" : "replaceState"]({
        ...window.history.state,
        ...(inPlaceOfSheet ? { seiraSheet: undefined } : {}),
        seiraThreadPosition: { trail: next.trail, index },
        seiraPane: level,
      }, "", url);
      previous = next;
      saveBounds(next);
      recordBounds(next);
    };
    // A direct link has no parent entries. A tap on an owner skips the list on the way in.
    if (target === "chat" && (!current || current === "owners" || !sameOwner)) {
      write("owners", Boolean(current && current !== "owners" && !sameOwner));
      write("threads", true);
      write("chat", true);
    } else {
      const push = target ? current === "threads" && target === "chat" : changed && previous !== null;
      write(target, push);
    }
    if (target && target !== pane) setPane(target);
  }, [address, hydrated, activeView, id, threadId, switchingTo, recordBounds, narrow, pane, revealThread]);

  const canGoBack = Boolean(bounds && bounds.index > 0);
  const canGoForward = Boolean(bounds && bounds.index < bounds.last);
  const traverse = useCallback((direction: "back" | "forward") => {
    const current = boundsRef.current;
    if (!current || traversing.current || (direction === "back" ? current.index <= 0 : current.index >= current.last)) return;
    traversing.current = true;
    window.history[direction]();
  }, []);
  const threadOwner = narrow && pane === "threads"
    ? lists.groups.find((group) => group.id === id) ?? lists.bots.find((bot) => bot.id === id)
    : undefined;
  const visiblePane: Pane = narrow && pane === "threads" && !threadOwner ? "owners" : pane;
  return useMemo(() => ({
    pane: visiblePane, threadOwner, openChat, openOwners,
    canGoBack,
    canGoForward,
    back: () => traverse("back"),
    forward: () => traverse("forward"),
  }), [canGoBack, canGoForward, traverse, visiblePane, threadOwner, openChat, openOwners]);
}

import { useEffect, useRef, useState } from "react";
import { openChatLink } from "@/components/ThreadRefs";
import { threadLinkFromSearch } from "@/lib/thread-refs";
import type { Action, AppState } from "@/state/store";

function readAddress() {
  return { link: threadLinkFromSearch(window.location.search) };
}

export function useThreadLocation(state: AppState, dispatch: (action: Action) => void, threadsShown: boolean): void {
  const [address, setAddress] = useState<ReturnType<typeof readAddress> | null>(readAddress);
  const replace = useRef(true);
  const handled = useRef<typeof address>(null);
  const owner = state.groups.find((group) => group.id === state.selectedId) ?? state.bots.find((bot) => bot.id === state.selectedId);
  const { id, threadId, switchingTo } = owner ?? {};
  const { activeView, hydrated } = state;

  useEffect(() => {
    const restore = () => setAddress(readAddress());
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);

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
    if (url.searchParams.get("bot") === id && url.searchParams.get("thread") === threadId) return;
    url.searchParams.set("bot", id);
    url.searchParams.set("thread", threadId);
    window.history[update](window.history.state, "", url);
  }, [address, hydrated, activeView, id, threadId, switchingTo]);
}

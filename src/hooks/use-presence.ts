import { useEffect, useRef } from "react";
import { useLanguageChoice } from "@/lib/language-preference";
import { duePing, isComposerInput, openTarget, pingState, presenceBody, shownLanguage } from "@/lib/presence-client";
import { useShowThreads } from "@/lib/thread-preferences";
import { existingThreadTarget } from "@/lib/thread-target";
import { openThread } from "@/state/thread-navigation";
import { api, type Action, type AppState } from "@/state/store";

const ACTIVITY = ["focus", "pointerdown", "keydown"] as const;

function selection(state: AppState): string {
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  const threadId = bot ? bot.switchingTo ?? bot.threadId : state.groups.find((group) => group.id === state.selectedId)?.threadId;
  return `${state.selectedId}\n${threadId ?? ""}`;
}

/** The bot conversation open in front of the person, if one is. */
function openChat(state: AppState): string | undefined {
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  return bot ? bot.switchingTo ?? bot.threadId : undefined;
}

/** Tells the server the person is here and which chat they have open, and opens the chat the answer names: the brief the
 * Chief posted for this arrival. */
export function usePresence(state: AppState, dispatch: (action: Action) => void): void {
  const showThreads = useShowThreads();
  const lastPing = useRef<number | null>(null);
  const language = shownLanguage(state.config?.language, useLanguageChoice());
  const latest = useRef({ state, dispatch, showThreads, language });
  latest.current = { state, dispatch, showThreads, language };
  const sentLanguage = useRef(language);
  const pingNow = useRef<() => void>(() => {});
  const typed = useRef(false);
  useEffect(() => {
    if (!state.hydrated) return;
    let shown = document.visibilityState === "visible";
    const ping = (force = false, hidden = false) => {
      const now = Date.now();
      if (!force && !duePing(lastPing.current, now)) return;
      // An away ping leaves the limit open so the ping on return is not held back.
      lastPing.current = hidden ? null : now;
      const sentState = pingState({ hidden, typed: typed.current });
      if (!hidden) typed.current = false;
      const sentFrom = selection(latest.current.state);
      sentLanguage.current = latest.current.language;
      const body = presenceBody(Intl.DateTimeFormat().resolvedOptions().timeZone, sentLanguage.current, openChat(latest.current.state), sentState);
      void api("/api/presence/active", { method: "POST", body: JSON.stringify(body) }).then((answer) => {
        const live = latest.current;
        const target = existingThreadTarget(openTarget(answer), live.state);
        if (target && selection(live.state) === sentFrom) openThread(live.dispatch, target, live.state, live.showThreads);
      }, () => {});
    };
    const onActivity = () => ping();
    const onInput = (event: Event) => {
      if (!isComposerInput(event.target)) return;
      typed.current = true;
      ping();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        shown = true;
        ping();
      } else if (shown) {
        shown = false;
        ping(true, true);
      }
    };
    pingNow.current = () => ping(true);
    onVisible();
    for (const name of ACTIVITY) window.addEventListener(name, onActivity, { passive: true });
    window.addEventListener("input", onInput, { capture: true, passive: true });
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      pingNow.current = () => {};
      for (const name of ACTIVITY) window.removeEventListener(name, onActivity);
      window.removeEventListener("input", onInput, { capture: true });
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [state.hydrated]);
  useEffect(() => {
    if (language !== sentLanguage.current) pingNow.current();
  }, [language]);
}

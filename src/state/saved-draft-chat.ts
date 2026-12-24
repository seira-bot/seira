import { useEffect, type Dispatch } from "react";
import { rememberConversation } from "@/lib/last-conversation";
import { threadLinkFromSearch } from "@/lib/thread-refs";
import type { Action, AppState } from "./store";
import { chatOnScreen, openThread } from "./thread-navigation";

interface Chat { ownerId: string; threadId: string }
let typedIn: (Chat & { now: boolean }) | null = null;

/** This saved chat holds words, so the live app opens on it. `now`: the person typed there in this visit, which counts more
 * than a link in the address; words from an earlier visit don't. */
export function noteSavedDraft(chat: Chat, now: boolean): void {
  if (typedIn && (typedIn.now || !now) && typedIn.ownerId === chat.ownerId && typedIn.threadId === chat.threadId) return;
  typedIn = { ...chat, now };
  rememberConversation(chat.ownerId);
}

/** Another device may have moved the bot to another thread since the copy was saved. */
export function useSavedDraftChat(state: AppState, dispatch: Dispatch<Action>, threadsShown: boolean): void {
  useEffect(() => {
    const chat = typedIn;
    if (!state.hydrated || !chat) return;
    typedIn = null;
    if (!chat.now && threadLinkFromSearch(window.location.search) !== null) return;
    const shown = chatOnScreen(state), owner = [...state.bots, ...state.groups].find((one) => one.id === chat.ownerId);
    if (!shown || (shown.ownerId === chat.ownerId && shown.threadId === chat.threadId)) return;
    if (owner?.threadId === chat.threadId || owner?.tasks?.some((task) => task.threadId === chat.threadId)) openThread(dispatch, { botId: chat.ownerId, threadId: chat.threadId }, state, threadsShown);
  }, [state.hydrated]);
}

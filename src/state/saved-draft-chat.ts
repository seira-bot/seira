import { useEffect, type Dispatch } from "react";
import { rememberConversation } from "@/lib/last-conversation";
import type { Action, AppState } from "./store";
import { chatOnScreen, openThread } from "./thread-navigation";

interface Chat { ownerId: string; threadId: string }
let typedIn: Chat | null = null;

/** The person typed in this saved chat, so the live app opens on it. */
export function noteSavedDraft(chat: Chat): void {
  if (typedIn?.ownerId === chat.ownerId && typedIn.threadId === chat.threadId) return;
  typedIn = chat;
  rememberConversation(chat.ownerId);
}

/** Another device may have moved the bot to another thread since the copy was saved. */
export function useSavedDraftChat(state: AppState, dispatch: Dispatch<Action>, threadsShown: boolean): void {
  useEffect(() => {
    const chat = typedIn;
    if (!state.hydrated || !chat) return;
    typedIn = null;
    const shown = chatOnScreen(state), owner = [...state.bots, ...state.groups].find((one) => one.id === chat.ownerId);
    if (!shown || (shown.ownerId === chat.ownerId && shown.threadId === chat.threadId)) return;
    if (owner?.threadId === chat.threadId || owner?.tasks?.some((task) => task.threadId === chat.threadId)) openThread(dispatch, { botId: chat.ownerId, threadId: chat.threadId }, state, threadsShown);
  }, [state.hydrated]);
}

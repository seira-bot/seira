import { createContext, useContext } from "react";

/** The chat beside an open page is at least this wide, and so is the page at PAGE_MIN. */
export const PAGE_CHAT_MIN = 340;
export const PAGE_CHAT_DEFAULT = 380;
export const PAGE_CHAT_MAX = 640;
export const PAGE_MIN = 480;

const WIDTH_KEY = "seira-page-chat-width";

/** Whether the page and the chat fit side by side in this many pixels. */
export const pageFitsBeside = (width: number): boolean => width >= PAGE_CHAT_MIN + PAGE_MIN;

export function clampChatWidth(wanted: number, width: number): number {
  return Math.round(Math.max(PAGE_CHAT_MIN, Math.min(wanted, PAGE_CHAT_MAX, width - PAGE_MIN)));
}

export function loadChatWidth(): number {
  try {
    const saved = Number(localStorage.getItem(WIDTH_KEY));
    return saved >= PAGE_CHAT_MIN && saved <= PAGE_CHAT_MAX ? saved : PAGE_CHAT_DEFAULT;
  } catch {
    return PAGE_CHAT_DEFAULT;
  }
}

export function saveChatWidth(width: number): void {
  try {
    localStorage.setItem(WIDTH_KEY, String(width));
  } catch {
    // Storage can be full or blocked; the width still holds until the app restarts.
  }
}

/** What a page's bar needs to know about its place: whether the chat is beside it, and how to give the page the window. */
export interface PageLayout {
  beside: boolean;
  full: boolean;
  setFull(full: boolean): void;
  /** Shows the chat and puts the cursor in its message box. */
  ask(): void;
}

export const PageLayoutContext = createContext<PageLayout>({ beside: false, full: false, setFull: () => {}, ask: () => {} });
export const usePageLayout = (): PageLayout => useContext(PageLayoutContext);

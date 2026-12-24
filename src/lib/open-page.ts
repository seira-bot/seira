import { useSyncExternalStore } from "react";

import type { WhiteboardViewRef } from "../../shared/whiteboard";

// The page the person has open in the chat's page pane. It travels with what they type, so the bot knows which page
// "this" means while the page sits beside the conversation.
export type OpenPage =
  | { appId: string; rev: number; whiteboard?: undefined; document?: undefined; sheet?: undefined }
  | { appId?: undefined; whiteboard: WhiteboardViewRef; document?: undefined; sheet?: undefined }
  | { appId?: undefined; whiteboard?: undefined; document: { documentId: string; seq: number; selected?: string[] }; sheet?: undefined }
  | { appId?: undefined; whiteboard?: undefined; document?: undefined; sheet: { sheetId: string; seq: number; selected?: { tab: string; range: string } } };

/** What the message box says about the open page: its title, or how much is selected on it. */
export interface PageChip { kind: "document" | "sheet" | "whiteboard"; title: string; selection?: string }

/** What names an open page: the message id of an app page, or the id of a whiteboard, a document or a sheet. */
export const openPageKey = (page: OpenPage): string => page.appId ?? page.whiteboard?.boardId ?? page.document?.documentId ?? page.sheet!.sheetId;

const open = new Map<string, OpenPage>();
const listeners = new Set<() => void>();
const chips = new Map<string, PageChip>();
/** Chats whose next message goes without the open page: the person took its chip off. */
const left = new Set<string>();
const chipListeners = new Set<() => void>();
const chipsChanged = () => { for (const listener of chipListeners) listener(); };

/** One page at a time per chat: opening another tells the first to close. */
export function openPage(threadId: string, page: OpenPage): void {
  const was = open.get(threadId);
  open.set(threadId, page);
  if (was && openPageKey(was) !== openPageKey(page)) {
    chips.delete(threadId);
    left.delete(threadId);
    chipsChanged();
  }
  for (const listener of listeners) listener();
}

export function onPageOpened(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Only the page that opened clears itself, so closing an old pane never drops a newer one. `key` is the message id
 * of an app page or the id of a whiteboard. */
export function closePage(threadId: string, key: string): void {
  const page = open.get(threadId);
  if (!page || openPageKey(page) !== key) return;
  open.delete(threadId);
  chips.delete(threadId);
  left.delete(threadId);
  chipsChanged();
}

export function openPageFor(threadId: string): OpenPage | undefined {
  return open.get(threadId);
}

/** The page as the message box shows it. A new selection counts again after the person took the page off. */
export function describePage(threadId: string, chip: PageChip): void {
  const was = chips.get(threadId);
  if (was && was.kind === chip.kind && was.title === chip.title && was.selection === chip.selection) return;
  if (was && chip.selection !== undefined && was.selection !== chip.selection) left.delete(threadId);
  chips.set(threadId, chip);
  chipsChanged();
}

export function leavePageOut(threadId: string): void {
  left.add(threadId);
  chipsChanged();
}

/** The page to send with a message now, or nothing when the person took it off. It is on again for the next message. */
export function takePage(threadId: string): OpenPage | undefined {
  if (left.delete(threadId)) return void chipsChanged();
  return open.get(threadId);
}

export function usePageChip(threadId: string): PageChip | undefined {
  return useSyncExternalStore((listener) => {
    chipListeners.add(listener);
    return () => { chipListeners.delete(listener); };
  }, () => (left.has(threadId) ? undefined : chips.get(threadId)), () => undefined);
}

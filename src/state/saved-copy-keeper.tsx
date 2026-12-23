import { useContext, useEffect } from "react";
import { servedForOwner, type SavedCopy } from "@/lib/saved-copy";
import { dropSavedCopy, savedCopyOpenedAt, savedCopyOwner, stopSavedCopies, writeSavedCopy } from "@/lib/saved-copy-page";
import { buildSavedCopy, openChatLoaded } from "./saved-copy-build";
import { StoreSourceContext, type StoreSource } from "./store-context";
import { visibleMessages, type AppState } from "./store";

export const FIRST_SAVE_MS = 1_000;
export const SAVE_EVERY_MS = 10_000;

/** Something the last copy holds is gone from the app: a deleted message, bot or room must not wait on the disk. */
function lostSince(last: SavedCopy, state: AppState): boolean {
  const ids = new Set([...state.bots, ...state.groups].map((owner) => owner.id));
  if (last.sections.some(({ bots, rooms }) => [...bots, ...rooms].some((row) => !ids.has(row.id)))) return true;
  const chat = last.chat;
  if (!chat) return false;
  const owner = state.groups.find((group) => group.id === chat.ownerId) ?? state.bots.find((bot) => bot.id === chat.ownerId);
  const here = new Set(owner ? visibleMessages(owner).map((message) => message.id) : []);
  return chat.messages.some((message) => !here.has(message.id));
}

/** Saves the app's own state, as the server sent it, while this page may. Returns its end. */
export function keepSavedCopy(source: Pick<StoreSource, "getState" | "subscribe">): () => void {
  let seen: AppState | null = null, last: SavedCopy | null = null, lastAt = 0, dirty = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const save = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    const state = source.getState(), owner = savedCopyOwner();
    if (!dirty || !owner || !state.hydrated || !servedForOwner(state.servedFor, owner)) return;
    const loaded = openChatLoaded(state);
    if (!loaded && !(last && lostSince(last, state))) return;
    dirty = false;
    lastAt = Date.now();
    const copy = buildSavedCopy(state, owner, savedCopyOpenedAt(), lastAt);
    last = loaded ? copy : { ...copy, chat: null };
    void writeSavedCopy(last);
  };

  const changed = () => {
    const state = source.getState();
    if (!state.hydrated) return;
    dropSavedCopy();
    const owner = savedCopyOwner();
    if (!owner) return;
    // Another server answers at this address now: nothing it says may be filed under the first one.
    if (!servedForOwner(state.servedFor, owner)) return stopSavedCopies();
    if (seen && seen.bots === state.bots && seen.groups === state.groups && seen.sections === state.sections && seen.selectedId === state.selectedId && seen.pendingQueued === state.pendingQueued) return;
    seen = state;
    dirty = true;
    if (last && lostSince(last, state)) return save();
    timer ??= setTimeout(save, last ? Math.max(0, lastAt + SAVE_EVERY_MS - Date.now()) : FIRST_SAVE_MS);
  };

  const leaving = () => { if (document.visibilityState === "hidden") save(); };
  const unsubscribe = source.subscribe(changed);
  window.addEventListener("pagehide", save);
  document.addEventListener("visibilitychange", leaving);
  changed();
  return () => {
    unsubscribe();
    if (timer) clearTimeout(timer);
    window.removeEventListener("pagehide", save);
    document.removeEventListener("visibilitychange", leaving);
  };
}

export function SavedCopyKeeper() {
  const source = useContext(StoreSourceContext);
  useEffect(() => (source ? keepSavedCopy(source) : undefined), [source]);
  return null;
}

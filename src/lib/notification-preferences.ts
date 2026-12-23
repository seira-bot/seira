import { useSyncExternalStore } from "react";
import { windowPrefChanged } from "./window-pref-changes";

export const NOTIFICATION_SOUNDS_KEY = "seira-notification-sounds";
export const INBOX_EVERY_EVENT_KEY = "seira-inbox-every-event";
/** Holds the same choice in browsers where it was last made in a version with a separate notification feed. */
export const NOTIFICATION_FEED_KEY = "seira-notification-feed";
export const FINISHED_NOTIFICATIONS_KEY = "seira-finished-notifications";

const WATCHED_KEYS: ReadonlySet<string> = new Set([NOTIFICATION_SOUNDS_KEY, INBOX_EVERY_EVENT_KEY, NOTIFICATION_FEED_KEY, FINISHED_NOTIFICATIONS_KEY]);

let sessionChoice: boolean | undefined;
let everyEventSessionChoice: boolean | undefined;
let finishedSessionChoice: boolean | undefined;
const listeners = new Set<() => void>();

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function notificationSoundsEnabled(): boolean {
  if (sessionChoice !== undefined) return sessionChoice;
  try {
    return storage()?.getItem(NOTIFICATION_SOUNDS_KEY) !== "0";
  } catch {
    return true;
  }
}

function notify() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key !== null && !WATCHED_KEYS.has(event.key)) return;
  if (event.storageArea && event.storageArea !== storage()) return;
  sessionChoice = undefined;
  everyEventSessionChoice = undefined;
  finishedSessionChoice = undefined;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

export function setNotificationSounds(enabled: boolean): void {
  sessionChoice = enabled;
  try {
    const local = storage();
    const value = enabled ? "1" : "0";
    local?.setItem(NOTIFICATION_SOUNDS_KEY, value);
    if (local?.getItem(NOTIFICATION_SOUNDS_KEY) === value) sessionChoice = undefined;
  } catch {
  }
  notify();
  windowPrefChanged();
}

export function useNotificationSounds(): boolean {
  return useSyncExternalStore(subscribe, notificationSoundsEnabled, () => true);
}

/** Per device: the Inbox lists every event under For your info, not only the lines sent to it. */
export function inboxEveryEvent(): boolean {
  if (everyEventSessionChoice !== undefined) return everyEventSessionChoice;
  try {
    const local = storage();
    return (local?.getItem(INBOX_EVERY_EVENT_KEY) ?? local?.getItem(NOTIFICATION_FEED_KEY)) === "1";
  } catch {
    return false;
  }
}

export function setInboxEveryEvent(enabled: boolean): void {
  everyEventSessionChoice = enabled;
  try {
    const local = storage();
    const value = enabled ? "1" : "0";
    local?.setItem(INBOX_EVERY_EVENT_KEY, value);
    if (local?.getItem(INBOX_EVERY_EVENT_KEY) === value) {
      everyEventSessionChoice = undefined;
      local.removeItem(NOTIFICATION_FEED_KEY);
    }
  } catch {
    // Storage can be full or blocked; the choice still holds for this session.
  }
  notify();
}

export function useInboxEveryEvent(): boolean {
  return useSyncExternalStore(subscribe, inboxEveryEvent, () => false);
}

/** Per device: "done" notices only; approvals, questions and warnings always show. */
export function finishedNotificationsEnabled(): boolean {
  if (finishedSessionChoice !== undefined) return finishedSessionChoice;
  try {
    return storage()?.getItem(FINISHED_NOTIFICATIONS_KEY) !== "0";
  } catch {
    return true;
  }
}

export function setFinishedNotifications(enabled: boolean): void {
  finishedSessionChoice = enabled;
  try {
    const local = storage();
    const value = enabled ? "1" : "0";
    local?.setItem(FINISHED_NOTIFICATIONS_KEY, value);
    if (local?.getItem(FINISHED_NOTIFICATIONS_KEY) === value) finishedSessionChoice = undefined;
  } catch {
  }
  notify();
}

export function useFinishedNotifications(): boolean {
  return useSyncExternalStore(subscribe, finishedNotificationsEnabled, () => true);
}

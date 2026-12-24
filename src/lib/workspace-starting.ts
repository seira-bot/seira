import { useSyncExternalStore } from "react";

/** The local workspace whose server is starting in place of this page's. A null name is This computer. */
export interface StartingWorkspace { name: string | null }

let starting: StartingWorkspace | null = null;
const listeners = new Set<() => void>();

const KEYS = ["keydown", "keypress", "keyup", "paste"] as const;
const DRAGS = ["dragenter", "dragover", "drop"] as const;

/** The dialog makes the page inert, but the app also listens on the window: shortcuts, a paste, a dropped file. The
 * menu's own shortcuts still work, so a key keeps its default. */
const hold = (event: Event) => {
  if (!starting) return;
  // A prevented drop still reaches the app, which attaches nothing and takes its "Drop to attach" cover away.
  if (event.type !== "drop") event.stopImmediatePropagation();
  if ((DRAGS as readonly string[]).includes(event.type) || (event as Partial<KeyboardEvent>).key === "Escape") event.preventDefault();
};

/** Call before the app renders: a listener of the app's that came first would still hear the key. */
export function watchStartingWorkspace(): () => void {
  const stop = window.ogb?.environments?.onStarting?.((place) => {
    starting = place;
    for (const listener of listeners) listener();
  });
  if (!stop) return () => {};
  for (const type of [...KEYS, ...DRAGS]) window.addEventListener(type, hold, { capture: true });
  return () => {
    stop();
    starting = null;
    for (const type of [...KEYS, ...DRAGS]) window.removeEventListener(type, hold, { capture: true });
  };
}

export function useStartingWorkspace(): StartingWorkspace | null {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, () => starting, () => null);
}

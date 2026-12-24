import { createRequire } from "node:module";

const { LOCAL_ID } = createRequire(import.meta.url)("./environments.cjs");

/**
 * The page of this computer's server says which local workspace is starting while the switch replaces that server.
 *
 * @param {{ page(): Electron.WebContents | null, inFront(): boolean }} deps `page`: the window's page while it is this
 * computer's own, else null. `inFront`: the person is in this window, in its page or in the rail beside it.
 */
export function createWorkspaceStarting({ page, inFront }) {
  let turn = 0, current = null;
  const send = () => page()?.send("environments:starting", current);
  return {
    /** Answers what ends the message. A newer switch's message is not ended by an older one. */
    show(place) {
      const mine = ++turn;
      // This computer has no name of its own: the page says it in its language.
      current = { name: !place || place.id === LOCAL_ID ? null : place.name };
      send();
      // A click in the rail leaves the keyboard there, and a screen reader hears a dialog only in the focused page.
      const shown = page();
      if (shown && inFront()) shown.focus();
      return () => { if (mine === turn) { current = null; send(); } };
    },
    /** The new workspace's page comes next: it must not say this again. */
    leaving() { current = null; },
    /** The page was loaded again meanwhile. */
    pageReady() { if (current) send(); },
  };
}

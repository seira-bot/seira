// Going back to the server that the window left a moment ago: its page opens at once from what this device kept of it, and
// the server is asked meanwhile. Any other opening waits for the server first (public/app-files-worker.js for its page,
// src/lib/open-without-server.ts for who is signed in there).
// Security: the saved copy then shows before the server has said who is signed in. So this holds for the one server just
// left, for five minutes, in this run of the app, and only while the last answer about its session named a person. This
// process keeps all of that and no page can ask for it: the page load carries a header that only this process can add.

export const BACK_WITHIN_MS = 5 * 60_000;
/** Read by public/app-files-worker.js. Its value is the time of the page load: the browser sends it again with every later
 * reload of that page and on the way back to it. */
export const BACK_HEADER = "x-seira-back";

const addressOf = (url) => { try { return new URL(url); } catch { return null; } };

/** @param {{ opens(origin: string): boolean, now(): number }} deps `opens`: that server's page opens from this device alone. */
export function createJustLeft({ opens, now }) {
  /** The servers whose last answer about this device's session named a person. */
  const named = new Set();
  let here = null, left = null, back = null;
  const may = ({ origin, at }) => { const since = now() - at; return since >= 0 && since < BACK_WITHIN_MS && named.has(origin) && opens(origin); };
  return {
    /** The page of `origin` was told who is signed in there: a person, or not. */
    answered(origin, person) { if (person) named.add(origin); else named.delete(origin); },
    /** An answer to any request of this app, also one no page made: the server does not know this device's session any more. */
    responded({ url, statusCode }) {
      const at = addressOf(url);
      if (at && (statusCode === 401 || (statusCode === 403 && at.pathname === "/api/auth/session"))) named.delete(at.origin);
    },
    /** The window shows the page at `url`. */
    navigated(url) {
      const origin = addressOf(url)?.origin ?? null;
      // A page that loads itself again waits for the server.
      back = back?.origin === origin && !back.shown ? { ...back, shown: true } : null;
      if (here !== origin) left = here && { origin: here, at: now() };
      here = origin;
    },
    /** How the window loads `url`. */
    loadOptions(url) {
      const page = addressOf(url);
      back = page?.pathname === "/" && left?.origin === page.origin && may(left) ? { ...left, shown: false } : null;
      return back ? { extraHeaders: `${BACK_HEADER}: ${now()}` } : {};
    },
    /** Whether the page of `origin` that asks was loaded this way. Only its first question gets a yes. */
    cameBack(origin) {
      if (back?.origin !== origin) return false;
      const yes = may(back);
      back = null;
      return yes;
    },
  };
}

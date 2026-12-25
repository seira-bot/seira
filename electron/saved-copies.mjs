// The saved copy a page keeps of its server (src/lib/saved-copy-db.ts) lives in that page's own address, which no other page
// can reach. So the app keeps the two rules that cross addresses: at most five servers have a copy, and a server that left
// the list has none.

import { createJustLeft } from "./just-left.mjs";

export const SAVED_SERVERS_MAX = 5;

const known = (value) => (Array.isArray(value?.opened) ? value.opened : []).filter((entry) =>
  entry && typeof entry.origin === "string" && Number.isFinite(entry.at) && (entry.dir === null || typeof entry.dir === "string"))
  .map(({ origin, dir, at, listed, gone, opens }) => ({ origin, dir, at, listed: listed === true, gone: gone === true, ...(opens === true ? { opens } : {}) }));

const addresses = (value) => (Array.isArray(value?.owed) ? value.owed : []).filter((origin) => typeof origin === "string" && origin !== "");

/**
 * @param {{
 *   store: { read(): unknown, write(value: unknown): void },
 *   clear(origin: string): Promise<unknown>,
 *   saved(): { environments: Array<{ origin?: string, dataDir?: string }> },
 *   localOrigin(): string,
 *   localDir(): string,
 *   exists(dir: string): boolean,
 *   log?(line: string): void,
 *   now?(): number,
 * }} deps `store`: addresses and folders the list of servers already holds, no secret and nothing from a chat.
 */
export function createSavedCopies({ store, clear, saved, localOrigin, localDir, exists, log = () => {}, now = Date.now }) {
  let opened = null, written = "";
  /** Each address still to clear, with its latest try: an older try that works does not settle a newer one that failed. */
  const owed = new Map();
  const record = () => ({ opened, owed: [...owed.keys()] });
  const entries = () => {
    if (opened) return opened;
    let value = null;
    try { value = store.read(); } catch { /* nothing kept yet */ }
    opened = known(value);
    for (const origin of addresses(value)) owed.set(origin, null);
    written = JSON.stringify(record());
    return opened;
  };
  const keep = (next) => {
    opened = next;
    const value = record(), text = JSON.stringify(value);
    if (text === written) return;
    try { store.write(value); written = text; } catch (error) { log(`saved copies: could not keep the list (${error?.message ?? error})`); }
  };
  /** Clears `origins` and what an earlier event could not, one try each. They are on record first, so a clear that fails
   * or that the app's end cuts off waits for the next event or the next start. */
  const settle = (next, origins) => {
    for (const origin of origins) owed.set(origin, null);
    keep(next);
    return Promise.all([...owed.keys()].map(async (origin) => {
      const attempt = Symbol(origin);
      owed.set(origin, attempt);
      try { await clear(origin); } catch (error) { return log(`saved copies: could not clear one (${error?.message ?? error})`); }
      if (owed.get(origin) !== attempt) return;
      owed.delete(origin);
      keep(entries());
    }));
  };
  const listedDir = (dir) => saved().environments.some((entry) => entry.dataDir === dir);

  /** The entries without what left the list, and the addresses to clear for it. */
  function withoutUnlisted(from) {
    const origins = new Set(saved().environments.map((entry) => entry.origin).filter(Boolean)), cleared = [];
    let next = from;
    for (const entry of from) {
      if (entry.gone || (entry.dir === null ? origins.has(entry.origin) : exists(entry.dir) && (!entry.listed || listedDir(entry.dir)))) continue;
      cleared.push(entry.origin);
      // This computer's workspaces share one address, so their copies go together. A page can still be open at a
      // server's address, so that one is cleared once more when the window has left it.
      next = entry.dir === null ? next.map((other) => (other === entry ? { ...entry, gone: true } : other)) : next.filter((other) => other.origin !== entry.origin);
    }
    return { next, cleared };
  }

  /** Every way a server leaves the list ends here: Remove from list, a sign-out, a team left. */
  function listChanged() {
    const { next, cleared } = withoutUnlisted(entries());
    return settle(next, cleared);
  }

  /** The window went to `url`. */
  function navigated(url) {
    justLeft.navigated(url);
    let page;
    try { page = new URL(url); } catch { return Promise.resolve(); }
    const { origin } = page, local = origin === localOrigin();
    const cleared = entries().filter((entry) => entry.gone && entry.origin !== origin).map((entry) => entry.origin);
    let next = entries().filter((entry) => !entry.gone || entry.origin === origin);
    if (page.pathname !== "/home" && (local || saved().environments.some((entry) => entry.origin === origin))) {
      const dir = local ? localDir() : null, opens = !local && next.some((entry) => entry.origin === origin && entry.opens);
      next = [{ origin, dir, at: now(), listed: local && listedDir(dir), gone: false, ...(opens ? { opens } : {}) }, ...next.filter((entry) => entry.origin !== origin || entry.dir !== dir)];
      while (next.length > SAVED_SERVERS_MAX) {
        const last = next.findLast((entry) => next.find((other) => other.origin === entry.origin) === entry);
        // The rest are this address's own, and its page keeps that count itself.
        if (last.origin === origin) { next = next.slice(0, SAVED_SERVERS_MAX); break; }
        cleared.push(last.origin);
        next = next.filter((entry) => entry.origin !== last.origin);
      }
    }
    const listed = withoutUnlisted(next);
    return settle(listed.next, [...cleared, ...listed.cleared]);
  }

  /** This app no longer shows another computer's bots, which it showed at the local address. */
  function unpaired() {
    return settle(entries().filter((entry) => entry.origin !== localOrigin()), [localOrigin()]);
  }

  /** The page at `origin` said whether it has a saved copy and its app files, so that it opens while its server does not answer. */
  function opensAlone(origin, ready) {
    if (!ready) justLeft.answered(origin, false);
    keep(entries().map((entry) => {
      if (entry.origin !== origin || entry.dir !== null || entry.gone) return entry;
      const { opens: _, ...rest } = entry;
      return ready ? { ...rest, opens: true } : rest;
    }));
  }
  const opens = (origin) => entries().some((entry) => entry.origin === origin && !entry.gone && entry.opens === true) && !owed.has(origin);
  // Security: a server that was added through a tunnel can have had the app's own address, and its files are still kept
  // there. This computer must not open with them.
  const justLeft = createJustLeft({ opens: (origin) => origin !== localOrigin() && opens(origin), now });

  return { navigated, listChanged, unpaired, opensAlone, opens, justLeft };
}

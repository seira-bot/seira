// The saved copy a page keeps of its server (src/lib/saved-copy-db.ts) lives in that page's own address, which no other page
// can reach. So the app keeps the two rules that cross addresses: at most five servers have a copy, and a server that left
// the list has none.

export const SAVED_SERVERS_MAX = 5;

const known = (value) => (Array.isArray(value?.opened) ? value.opened : []).filter((entry) =>
  entry && typeof entry.origin === "string" && Number.isFinite(entry.at) && (entry.dir === null || typeof entry.dir === "string"))
  .map(({ origin, dir, at, listed, gone }) => ({ origin, dir, at, listed: listed === true, gone: gone === true }));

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
  let opened = null;
  const entries = () => { if (!opened) try { opened = known(store.read()); } catch { opened = []; } return opened; };
  const keep = (next) => {
    if (JSON.stringify(next) === JSON.stringify(entries())) return;
    opened = next;
    try { store.write({ opened: next }); } catch (error) { log(`saved copies: could not keep the list (${error?.message ?? error})`); }
  };
  const wipe = (origin) => Promise.resolve().then(() => clear(origin)).catch((error) => log(`saved copies: could not clear one (${error?.message ?? error})`));
  const listedDir = (dir) => saved().environments.some((entry) => entry.dataDir === dir);

  /** Every way a server leaves the list ends here: Remove from list, a sign-out, a team left. */
  function listChanged() {
    const origins = new Set(saved().environments.map((entry) => entry.origin).filter(Boolean)), cleared = [];
    let next = entries();
    for (const entry of next) {
      if (entry.gone || (entry.dir === null ? origins.has(entry.origin) : exists(entry.dir) && (!entry.listed || listedDir(entry.dir)))) continue;
      cleared.push(entry.origin);
      // This computer's workspaces share one address, so their copies go together. A page can still be open at a
      // server's address, so that one is cleared once more when the window has left it.
      next = entry.dir === null ? next.map((other) => (other === entry ? { ...entry, gone: true } : other)) : next.filter((other) => other.origin !== entry.origin);
    }
    keep(next);
    return Promise.all([...new Set(cleared)].map(wipe));
  }

  /** The window went to `url`. */
  function navigated(url) {
    let page;
    try { page = new URL(url); } catch { return Promise.resolve(); }
    const { origin } = page, local = origin === localOrigin();
    const cleared = entries().filter((entry) => entry.gone && entry.origin !== origin).map((entry) => entry.origin);
    let next = entries().filter((entry) => !entry.gone || entry.origin === origin);
    if (page.pathname !== "/home" && (local || saved().environments.some((entry) => entry.origin === origin))) {
      const dir = local ? localDir() : null;
      next = [{ origin, dir, at: now(), listed: local && listedDir(dir), gone: false }, ...next.filter((entry) => entry.origin !== origin || entry.dir !== dir)];
      while (next.length > SAVED_SERVERS_MAX) {
        const last = next.findLast((entry) => next.find((other) => other.origin === entry.origin) === entry);
        // The rest are this address's own, and its page keeps that count itself.
        if (last.origin === origin) { next = next.slice(0, SAVED_SERVERS_MAX); break; }
        cleared.push(last.origin);
        next = next.filter((entry) => entry.origin !== last.origin);
      }
    }
    keep(next);
    return Promise.all([...new Set(cleared)].map(wipe)).then(listChanged);
  }

  /** This app no longer shows another computer's bots, which it showed at the local address. */
  function unpaired() {
    keep(entries().filter((entry) => entry.origin !== localOrigin()));
    return wipe(localOrigin());
  }

  return { navigated, listChanged, unpaired };
}

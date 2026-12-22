/**
 * Whether this computer's server starts with the app. A launch may hold it (remote-only mode); whatever needs This
 * computer later starts it then, once, without an app restart. Without `hold(true)` everything here passes straight through.
 *
 * @param {{
 *   start(): Promise<boolean>,
 *   isReady(): boolean,
 *   origin(): string,
 *   started?(change: { from: string, to: string }): unknown,
 *   failurePage(): string,
 *   busy?(on: boolean): void,
 *   log?(line: string): void,
 * }} deps `start`: starts the server on the first free port, true once it answers. `origin`: this computer's own origin,
 * on another port once a start had to move. `started`: right after a held server's start, before anything loads from it.
 * `failurePage`: the page for a server that didn't start. `busy`: a start is under way.
 */
export function createLocalServerLaunch({ start, isReady, origin, started = () => {}, failurePage, busy = () => {}, log = () => {} }) {
  let held = false, starting = null, turn = 0;

  async function run() {
    const from = origin();
    log("local server: held at launch; starting it now");
    busy(true);
    try {
      if ((await start()) !== true) return false;
      held = false;
      await started({ from, to: origin() });
      return true;
    } catch (error) {
      log(`local server: could not start (${error?.message ?? error})`);
      return !held;
    } finally { busy(false); }
  }
  /** True once this computer's server may be asked: at once unless a launch held it. A start that failed isn't tried again
   * before the app restarts, as at any launch. */
  const ensure = () => (held ? starting ??= run() : Promise.resolve(true));

  return {
    /** The launch's choice, once, before anything starts: `on` keeps the server from starting. Answers `on`. */
    hold(on) {
      held = on === true;
      if (held) log("local server: not started, this app is used only for its saved servers");
      return held;
    },
    /** This computer's server was held at launch and isn't up. */
    held: () => held,
    ensure,
    /** Loads `url` with `go`. A page of this computer's waits for a held server first, and gives way to a newer load. */
    load(url, go) {
      const mine = ++turn, from = origin();
      if (!held || isReady() || !(url === from || url.startsWith(`${from}/`))) return go(url);
      return ensure().then((ok) => (mine !== turn ? false : go(ok ? `${origin()}${url.slice(from.length)}` : failurePage())));
    },
  };
}

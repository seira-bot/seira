import environments from "./environments.cjs";
import { createLocalServerLaunch } from "./local-server-launch.mjs";
import { handSaved } from "./own-home-main.mjs";
import { createRemoteOnly, createUnreachableServer, withRemoteOnlyActive } from "./remote-only.mjs";

/**
 * Remote-only mode in the main process: the launch that keeps this computer's server from starting, and every way back.
 *
 * @param {{
 *   prefs: { remoteOnly(): boolean, setRemoteOnly(on: boolean): void },
 *   state(): { environments: any[], activeId: string },
 *   local: { start(): Promise<boolean>, isReady(): boolean, origin(): string, failurePage(): string },
 *   window: { current(): any, create(): unknown, navigate(url: string): Promise<unknown> },
 *   places: { changed(): void, switchTo(id: string): unknown, choose(id: string): unknown },
 *   trustLocalOrigin(origin: string): void,
 *   resumeLaunch(): unknown,
 *   unreachablePage(server: { name: string, origin: string }): string,
 *   dialog: { showMessageBox(options: object): Promise<{ response: number }> },
 *   startFailed(): void,
 *   t(key: string, params?: object): string,
 *   log?(line: string): void,
 * }} deps `local.start`: starts this computer's server on the first free port. `places.switchTo`: the app's own switch; `places.choose`: the
 * person's. `trustLocalOrigin`: whose page may use this computer from now on. `resumeLaunch`: what a launch does once this
 * computer's server answers. `startFailed`: the mode went off and the server didn't start.
 */
export function createRemoteOnlyMain({ prefs, state, local, window, places, trustLocalOrigin, resumeLaunch, unreachablePage, dialog, startFailed, t, log = () => {} }) {
  const open = () => { const win = window.current(); return win && !win.isDestroyed() ? win : null; };
  const localServer = createLocalServerLaunch({ ...local, log,
    busy: (on) => open()?.setProgressBar(on ? 2 : -1),
    async started({ from, to }) {
      trustLocalOrigin(to);
      // Security: a window's preload keeps the local origin it was made with, so a server on another port gets a new window.
      const old = from === to ? null : open();
      if (old) { window.create(); old.destroy(); }
      await resumeLaunch();
    } });
  const { applies, hides } = createRemoteOnly({ on: () => prefs.remoteOnly(), state, localOrigin: local.origin });

  /** The mode went on or off. Off starts a held server; on leaves a running one until the app quits, so no work stops. */
  function changed(on) {
    places.changed();
    const next = withRemoteOnlyActive(state(), on);
    if (next !== state()) void places.switchTo(next.activeId);
    if (!on) void localServer.ensure().then((ok) => { if (!ok) startFailed(); });
  }
  function turnOff() {
    prefs.setRemoteOnly(false);
    changed(false);
  }
  const ask = createUnreachableServer({ showMessageBox: (options) => dialog.showMessageBox(options), t,
    showPage: (entry) => window.navigate(unreachablePage(entry)),
    retry: (entry) => (state().activeId === entry.id ? window.navigate(entry.origin) : null),
    showComputer: () => { turnOff(); return places.choose(environments.LOCAL_ID); } });

  return {
    localServer,
    applies,
    hides,
    changed,
    turnOff,
    /** Decides at launch, once, whether this computer's server stays off. */
    holdAtLaunch: () => localServer.hold(applies()),
    /** The saved server on screen while this computer's server is held: the place the app opens by itself. */
    onlyServer() {
      const entry = localServer.held() ? environments.activeEnvironment(state()) : null;
      return handSaved(entry) ? entry : null;
    },
    /** Takes over a saved server that didn't load while This computer is hidden. False for any other place. */
    unreachable(entry, reason) {
      if (!handSaved(entry) || !applies()) return false;
      log(`${reason} This computer is hidden, so the person chooses`);
      void ask(entry, reason).catch((error) => log(`unreachable server: ${error?.message ?? error}`));
      return true;
    },
  };
}

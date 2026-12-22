import environments from "./environments.cjs";
import { handSaved } from "./own-home-main.mjs";

/** Remote-only mode needs a server saved by hand to open instead of This computer. */
export const remoteOnlyAvailable = (state) => state.environments.some(handSaved);

/** True while This computer is left out of the places a window lists. Switched on with no saved server, it hides nothing. */
export const remoteOnlyApplies = (on, state) => on === true && remoteOnlyAvailable(state);

/** The mode as the rest of the window asks it. `hides(origin)`: that address is This computer's while the mode leaves it out, so
 * its bots reach neither Glance nor a notification, even while its page is open for its settings.
 * @param {{ on(): boolean, state(): any, localOrigin(): string }} deps */
export function createRemoteOnly({ on, state, localOrigin }) {
  const applies = () => remoteOnlyApplies(on(), state());
  return { applies, hides: (origin) => applies() && origin === localOrigin() };
}

/** A named workspace of This computer (`kind: "local"`) is part of This computer, so the mode leaves it out too. */
const onThisComputer = (state) => state.activeId === environments.LOCAL_ID || state.environments.some((entry) => entry.id === state.activeId && entry.kind === "local");

/** The state with a saved server active in place of This computer or one of its named workspaces; the same state when
 * remote-only does not apply or the window already shows another place. */
export function withRemoteOnlyActive(state, on) {
  if (!remoteOnlyApplies(on, state) || !onThisComputer(state)) return state;
  return environments.withActive(state, state.environments.find(handSaved).id);
}

/**
 * A saved server that didn't load while This computer is hidden: the window keeps a page with Try again, and a dialog
 * offers the way back to This computer. Falling back there by itself would start the server the person turned off.
 * @param {{ showMessageBox(options: object): Promise<{ response: number }>, showPage(server: { name: string, origin: string }): unknown,
 *   retry(server: { name: string, origin: string }): unknown, showComputer(): unknown, t(key: string, params?: object): string }} deps
 */
export function createUnreachableServer({ showMessageBox, showPage, retry, showComputer, t }) {
  let asking = false;
  return async (server, reason) => {
    await showPage(server);
    if (asking) return;
    asking = true;
    let response = 2;
    try {
      ({ response } = await showMessageBox({
        type: "warning", noLink: true, defaultId: 0, cancelId: 2,
        buttons: [t("cloudHome.tryAgain"), t("native.menu.showLocal"), t("native.common.cancel")],
        message: t("native.dialog.unreachable.title", { name: server.name }),
        detail: t("native.remoteOnly.unreachable", { reason }),
      }));
    } finally { asking = false; }
    if (response === 0) await retry(server);
    else if (response === 1) await showComputer();
  };
}

// The window that copies signed-in sites from this computer to a server of the person's own.
//
// Security: that server's page runs in the main window, and it must not learn this computer's browser profiles or sites,
// start a copy or press its button. So the copy has a window of its own with this app's page and a small preload. It loads
// nothing and goes nowhere, and only its own main frame may ask for a step. The app's menus and the rail's own page open
// it. A server's page can't, and nothing that page says reaches it but whether its skin is light or dark.
import { fileURLToPath } from "node:url";

import { createSiteCopyFlow } from "./site-copy-flow.mjs";
import { siteCopyPageHtml } from "./site-copy-page.mjs";
import { acceptsBadCertificates, createSiteCopy, siteCopyWorkerEntry } from "./site-copy-sender.mjs";
import { plainName, readCopyServer } from "./site-copy-server.mjs";
import { siteCopyView } from "./site-copy-view.mjs";
import skins from "./skin-overlay.cjs";
import { windowBackground } from "./window-chrome.mjs";

const PRELOAD = fileURLToPath(new URL("./site-copy-preload.cjs", import.meta.url));

/**
 * @param {{
 *   app: Electron.App, BrowserWindow: typeof Electron.BrowserWindow, dialog: Electron.Dialog, ipcMain: Electron.IpcMain,
 *   servers(): Array<{ id: string, name: string, origin?: string }>,
 *   own(server: any): boolean,
 *   fetch: typeof globalThis.fetch,
 *   fork(entry: string, args: string[], options: object): any,
 *   parent(): Electron.BrowserWindow | null,
 *   dark(): boolean,
 *   text: { t(key: string, params?: object): string, listFormat(names: string[]): string, intlTag(): string },
 *   icon?: string, entry?: string, lenient?(): boolean, platform?: NodeJS.Platform, store?: boolean, now?(): number,
 * }} deps `servers`: the saved places. `own`: a server the person connected by hand, never a Cloud. `fetch`: the default
 * session's. `parent`: the main window.
 */
export function installSiteCopy({ app, BrowserWindow, dialog, ipcMain, servers, own, fetch: fetchImpl, fork, parent, dark, text, icon,
  entry = siteCopyWorkerEntry(process.resourcesPath), lenient = () => acceptsBadCertificates(app.commandLine), platform = process.platform, store = process.mas === true, now }) {
  const copies = createSiteCopy({ servers, fetch: fetchImpl, fork, entry, lenient, platform, store });
  const offers = (server) => !store && (platform === "linux" || platform === "darwin") && own(server);
  let open = null, theme = null;

  const reveal = ({ win }) => { win.show(); win.focus(); };
  const mainWindow = () => { const win = parent(); return win && !win.isDestroyed() ? win : null; };
  /** How a copy ended, when its own page can't say it any more. */
  const tell = ({ title, lines, buttons }) => {
    const owner = mainWindow(), message = { type: "info", title: text.t("native.siteCopy.window"), message: title, detail: lines.join("\n\n"), buttons: [buttons.close] };
    void (owner ? dialog.showMessageBox(owner, message) : dialog.showMessageBox(message)).catch(() => {});
  };

  function create(id) {
    const saved = () => {
      const server = servers().find((candidate) => candidate.id === id && offers(candidate));
      return server ? { name: plainName(server.name, server.origin), origin: server.origin } : null;
    };
    const owner = mainWindow();
    const win = new BrowserWindow({
      width: 500, height: 580, minWidth: 360, minHeight: 440, maximizable: false, fullscreenable: false, show: false,
      title: text.t("native.siteCopy.window"), icon, autoHideMenuBar: true, backgroundColor: windowBackground(theme ? theme === "dark" : dark()),
      ...(owner ? { parent: owner } : {}),
      webPreferences: { preload: PRELOAD, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, partition: "seira-site-copy" },
    });
    const mine = { id, win, view: null, loaded: false, away: false, crashed: false, flow: null };
    const paint = () => { if (mine.view && mine.loaded) win.webContents.send("site-copy:view", mine.view); };
    mine.flow = createSiteCopyFlow({
      server: saved, open: () => copies.open(id), read: (origin) => readCopyServer(origin, fetchImpl), now,
      show(state) {
        if (win.isDestroyed()) {
          if (state && mine.crashed) tell(siteCopyView(state, text));
          return;
        }
        if (!state) { win.destroy(); return; }
        mine.view = siteCopyView(state, text);
        paint();
        if (mine.away) { mine.away = false; reveal(mine); }
      },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    win.webContents.on("did-finish-load", () => { mine.loaded = true; win.webContents.send("site-copy:theme", theme); paint(); });
    win.webContents.on("render-process-gone", () => { mine.crashed = true; win.destroy(); });
    win.on("page-title-updated", (event) => event.preventDefault());
    win.once("ready-to-show", () => reveal(mine));
    win.on("close", (event) => {
      if (mine.flow.leave()) return;
      event.preventDefault();
      mine.away = true;
      win.hide();
    });
    win.on("closed", () => {
      if (open === mine) open = null;
      if (!mine.crashed || !mine.flow.crashed()) mine.flow.leave();
    });
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(siteCopyPageHtml())}`).catch(() => {});
    return mine;
  }

  ipcMain.handle("site-copy:act", (event, action) => {
    const contents = open?.win.webContents;
    if (!contents || event.sender !== contents || !event.senderFrame || event.senderFrame !== contents.mainFrame) throw new Error("site-copy:act is only available in the window that copies sign-ins");
    if (action?.do === "close") open.win.close(); else void open.flow.act(action);
  });
  app.on("before-quit", () => open?.win.destroy());

  return {
    /** Whether a menu offers the copy for this saved place, and its words there. */
    offers,
    label: (server) => text.t("native.siteCopy.menu", { name: plainName(server.name, server.origin) }),
    /** Opens the window for a saved server by its id, or shows the one that is open. False for any other place. */
    open(id) {
      if (!servers().some((server) => server.id === id && offers(server))) return false;
      if (open && (open.id === id || open.flow.sending())) {
        open.away = false;
        open.flow.returned();
        reveal(open);
        return true;
      }
      open?.win.destroy();
      open = create(id);
      void open.flow.begin();
      return true;
    },
    /** A page painted the app's skin: this window takes its light or dark. */
    skin(id) {
      if (!skins.isKnownSkin(id)) return;
      theme = skins.skinIsLight(id) ? "light" : "dark";
      if (open?.loaded) open.win.webContents.send("site-copy:theme", theme);
    },
  };
}

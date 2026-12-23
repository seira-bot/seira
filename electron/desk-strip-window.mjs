import { fileURLToPath } from "node:url";
import { DESK_STRIP_SIZE, deskStripPageHtml } from "./desk-strip-page.mjs";

const GAP = 8;
const SCREEN_EVENTS = Object.freeze(["display-metrics-changed", "display-added", "display-removed"]);

/** The middle of the right edge of the primary display's work area. A list too long for it scrolls inside. */
export function deskStripBounds({ workArea }, count) {
  const { width, bot, foot, pad } = DESK_STRIP_SIZE;
  const height = Math.min(count * bot + foot + 2 * pad, workArea.height - 2 * GAP);
  return { x: workArea.x + workArea.width - width - GAP, y: Math.round(workArea.y + (workArea.height - height) / 2), width, height };
}

const strips = new WeakSet();

export function isDeskStripWindow(win) {
  return strips.has(win);
}

export function createDeskStripWindow({ BrowserWindow, screen, platform = process.platform, preload = fileURLToPath(new URL("./desk-strip-preload.cjs", import.meta.url)) }) {
  let win = null, loaded = false, view = null;
  const live = () => Boolean(win) && !win.isDestroyed();
  const place = () => { if (live() && view) win.setBounds(deskStripBounds(screen.getPrimaryDisplay(), view.bots.length)); };

  function paint() {
    if (!live() || !loaded || !view) return;
    place();
    win.webContents.executeJavaScript(`render(${JSON.stringify(view)})`).catch(() => {});
    if (!win.isVisible()) win.showInactive();
  }

  function create() {
    const target = new BrowserWindow({
      // Electron/macOS: a panel does not take focus from the app in front.
      ...(platform === "darwin" ? { type: "panel" } : {}),
      ...deskStripBounds(screen.getPrimaryDisplay(), view.bots.length),
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      // Electron/macOS: lets a click on an inactive window reach the page.
      acceptFirstMouse: true,
      hiddenInMissionControl: true,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, preload },
    });
    strips.add(target);
    target.excludedFromShownWindowsMenu = true;
    target.setAlwaysOnTop(true, "floating");
    // Electron/macOS: skipTransformProcessType keeps the Dock icon.
    target.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false, skipTransformProcessType: true });
    target.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    target.webContents.on("will-navigate", (event) => event.preventDefault());
    target.webContents.on("did-finish-load", () => { if (win === target) { loaded = true; paint(); } });
    const close = () => { if (win === target) { win = null; loaded = false; for (const name of SCREEN_EVENTS) screen.removeListener(name, place); } };
    target.on("closed", close);
    target.webContents.on("render-process-gone", () => { close(); if (!target.isDestroyed()) target.destroy(); });
    for (const name of SCREEN_EVENTS) screen.on(name, place);
    target.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(deskStripPageHtml())}`).catch(() => {});
    return target;
  }

  return {
    show(next) {
      view = next;
      if (!live()) { loaded = false; win = create(); }
      paint();
    },
    /** Keeps the window for the next time Seira goes to the background. */
    hide() {
      view = null;
      if (live()) win.hide();
    },
    close() { view = null; if (live()) win.destroy(); },
    contents: () => (live() ? win.webContents : null),
  };
}

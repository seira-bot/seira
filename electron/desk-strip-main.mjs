import { createAvatarPictures } from "./avatar-pictures.mjs";
import { DESK_STRIP_LIMITS, validStripFeed } from "./desk-strip-model.mjs";
import { createDeskStripWindow } from "./desk-strip-window.mjs";
import { pageSender } from "./page-sender.mjs";

/** One window of the app losing focus to another of its windows is no trip to the background. */
export const BLUR_WAIT_MS = 150;

/**
 * The strip of pinned bots above other apps. It is off until the person turns it on, shows only while no window of this app
 * has focus, and never takes the focus itself: a click on a bot asks `revealChat({ botId, threadId })` to.
 * `supported`: false where an app cannot keep a window above others. `hides(origin)`: the person left the place at that
 * address out of this app, so its page feeds nothing. `prefs`: deskStripOn() and setDeskStripOn(). `onHidden()`: the
 * person hid the strip with its own button. `t`: the app's own words, so that a page writes none of them.
 */
export function installDeskStrip({ app, ipcMain, screen, BrowserWindow, nativeImage, fetch, getMainWindow, t, prefs, revealChat, hides = () => false, onHidden = () => {}, supported = true, setTimer = setTimeout, clearTimer = clearTimeout, createWindow = createDeskStripWindow }) {
  let feed = null, strip = null, on = supported && prefs.deskStripOn() === true, timer = null, leaving = false;
  const { contentsOf, askingOrigin, fromPage } = pageSender(getMainWindow);
  const pictures = createAvatarPictures({ fetch, nativeImage, onLoaded: () => draw(), keep: DESK_STRIP_LIMITS.bots });
  const labels = () => ({ strip: t("botDock.aria"), hide: t("botDock.hide"), working: t("chat.activity.working"), waiting: t("sidebar.preview.waiting"), unread: t("task.unread") });
  const watched = new WeakSet();

  function draw() {
    if (!on || leaving) { strip?.close(); strip = null; return; }
    if (!feed || feed.bots.length === 0 || BrowserWindow.getFocusedWindow() !== null) { strip?.hide(); return; }
    strip ??= createWindow({ BrowserWindow, screen });
    strip.show({ bots: feed.bots.map(({ botId, name, color, state, unread, avatarUrl }) => ({ botId, name, color, state, unread, avatar: pictures.find(avatarUrl) })), labels: labels() });
  }

  function forget() {
    feed = null;
    draw();
  }

  function watch(contents) {
    if (watched.has(contents)) return;
    watched.add(contents);
    contents.on("did-start-navigation", (details) => { if (details?.isMainFrame && !details.isSameDocument) forget(); });
    contents.on("render-process-gone", forget);
    // A feed sent while the page still loaded was not taken, and the page sends the same one only when it is told to.
    contents.on("did-stop-loading", () => { if (on && !feed && contents === contentsOf()) tell(); });
    // A window left open, even a hidden one, would keep the app running after its last real window closed.
    contents.once("destroyed", () => { strip?.close(); strip = null; forget(); });
  }

  const state = () => ({ on, supported });
  const tell = () => { try { contentsOf()?.send("desk-strip:changed", state()); } catch {} };

  const settle = () => { if (timer) clearTimer(timer); timer = null; };
  app.on("browser-window-focus", () => { settle(); leaving = false; draw(); });
  app.on("browser-window-blur", () => { settle(); timer = setTimer(() => { timer = null; draw(); }, BLUR_WAIT_MS); });
  // The app can take a while to end, and the strip must not stay above other apps meanwhile.
  app.on("before-quit", () => { settle(); leaving = true; draw(); });

  ipcMain.on("desk-strip:feed", (event, raw) => {
    if (event.sender === contentsOf()) watch(event.sender);
    const origin = askingOrigin(event);
    if (!origin || !on) return;
    if (hides(origin)) { forget(); return; }
    const clean = validStripFeed(raw);
    if (!clean) return;
    pictures.reset(origin);
    feed = clean;
    draw();
  });

  function set(next) {
    if (!supported || on === next) return;
    on = next;
    if (!on) feed = null;
    prefs.setDeskStripOn(on);
    tell();
    draw();
  }
  ipcMain.handle("desk-strip:state", fromPage("desk-strip:state", state));
  ipcMain.handle("desk-strip:set", fromPage("desk-strip:set", (next) => { if (typeof next === "boolean") set(next); return state(); }));

  const fromStrip = (event) => {
    const contents = strip?.contents();
    return Boolean(contents && event.sender === contents && event.senderFrame && event.senderFrame === contents.mainFrame);
  };
  ipcMain.handle("desk-strip-window:open", (event, botId) => {
    const bot = fromStrip(event) ? feed?.bots.find((entry) => entry.botId === botId) : null;
    if (!bot) return false;
    revealChat({ botId: bot.botId, threadId: bot.threadId });
    return true;
  });
  ipcMain.handle("desk-strip-window:hide", (event) => {
    if (!fromStrip(event)) return false;
    set(false);
    try { onHidden(); } catch {}
    return true;
  });
}

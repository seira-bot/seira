import { createAvatarPictures } from "./avatar-pictures.mjs";
import { actAllowed, cleanAct, initialState, step, validFeed } from "./glance-model.mjs";
import { createGlanceTray } from "./glance-tray.mjs";
import { validInset } from "./glance-top-inset.mjs";
import { createGlanceWindow } from "./glance-window.mjs";
import { pageSender } from "./page-sender.mjs";

/** The page answers an act within this time, or the answer counts as not sent. */
export const ACT_WAIT_MS = 10_000;
/** After this many helper failures in one run, Glance stays in the tray. */
const HELPER_FAILURES = 3;
/** Electron/Linux: Wayland gives an app no window position and no always-on-top, so Glance uses a tray icon there. */
export function isWaylandSession({ platform, env, switches = {} }) {
  if (platform !== "linux") return false;
  for (const value of [switches["ozone-platform"], switches["ozone-platform-hint"]]) {
    if (value === "wayland") return true;
    if (value === "x11") return false;
  }
  return env.XDG_SESSION_TYPE === "wayland" || (!env.XDG_SESSION_TYPE && Boolean(env.WAYLAND_DISPLAY));
}

/**
 * The visor's right-click menu: Minimize (or Restore while minimized), Reset Glance Position, then Hide Glance.
 * Reset is the View menu's item, greyed out the same way until the visor was dragged (`positioned`); without `onReset` it is left out.
 * It is a native menu, so arrow keys, Enter and Esc work in it like in every other menu of the app.
 */
export function glanceMenuTemplate({ minimized, t, onMinimize, onRestore, onHide, positioned = false, onReset = null }) {
  return [
    minimized ? { label: t("native.glance.restore"), click: () => onRestore() } : { label: t("native.glance.minimize"), click: () => onMinimize() },
    ...(onReset ? [{ label: t("native.menu.glanceReset"), enabled: positioned === true, click: () => onReset() }] : []),
    { type: "separator" },
    { label: t("native.glance.hide"), click: () => onHide() },
  ];
}

/**
 * Takes the feed the main window's page sends and shows it in the visor, or in the tray on Wayland.
 * `getMainWindow`: the main window, if any. `revealChat({ botId, threadId })`: raises the main window on that chat.
 * `hides(origin)`: the person left the place at that address out of this app (remote-only.mjs), so its page feeds nothing.
 * `prefs`: glanceHidden() and setGlanceHidden(), glanceMinimized() and setGlanceMinimized(),
 * glancePosition() and setGlancePosition(). `onHiddenChange()`: the View menu follows the choice.
 * `onMinimizedChange()`: the View menu follows Minimize and Restore, and drops them once the helper gives up and Glance goes to the tray.
 * `onPositionChange()`: the View menu and the visor's menu offer Reset Glance Position once the visor has been dragged.
 * `notify({ title, body })`: after Hide Glance in the visor's menu, says where to turn it back on; `trayHint()` is true when the tray has Show Glance.
 * The window's page reads and sets the choice on `glance:state` and `glance:set`, and hears it on `glance:changed`.
 */
export function installGlance({ ipcMain, screen, BrowserWindow, Tray, Menu, nativeImage, fetch, getMainWindow, prefs, t, revealChat, hides = () => false, onHiddenChange = () => {}, onMinimizedChange = () => {}, onPositionChange = () => {}, notify = () => {}, trayHint = () => false, platform = process.platform, isWayland = false, x11Available = false, createHelperVisor = null, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, resolveInset = null, createVisor = createGlanceWindow, createTray = createGlanceTray }) {
  let model = initialState(), feed = null, view = null, hidden = prefs.glanceHidden() === true;
  let minimized = prefs.glanceMinimized?.() === true;
  let visor = null, helper = false, failures = 0, helperOff = false, tray = null, timer = null, openToken = null, nextAct = 1, drawn = null;
  let inset = 0, insetReady = false, hideCount = 0, probing = null;
  const watched = new WeakSet(), waiting = new Map(), avatars = createAvatarPictures({ fetch, nativeImage, onLoaded: () => draw() });

  const { page, contentsOf, askingOrigin, fromPage } = pageSender(getMainWindow);
  const fromVisor = (event) => {
    const contents = visor?.contents();
    return Boolean(contents && event.sender === contents && event.senderFrame && event.senderFrame === contents.mainFrame);
  };

  const payloadOf = () => ({
    entries: view.entries.map((entry) => ({
      key: entry.key, botId: entry.botId, threadId: entry.threadId, name: entry.name, color: entry.color, state: entry.state,
      line: entry.line, ask: entry.ask, avatar: avatars.find(entry.avatarUrl),
    })),
    done: view.done, openOn: openToken ? { key: openToken.key, id: openToken.requestId } : null, labels: view.labels, attached: platform === "darwin",
    mini: minimized ? { label: t("native.glance.restore") } : null,
  });

  const helperUsable = () => isWayland && x11Available && Boolean(createHelperVisor) && !helperOff;
  /** False where Glance shows in the tray, with no visor to minimize. */
  const showsVisor = () => !isWayland || helperUsable();

  function draw() {
    if (!view) return;
    if (hidden) { visor?.close(); visor = null; drawn = null; insetReady = false; hideCount++; tray?.destroy(); tray = null; return; }
    const useHelper = helperUsable();
    if (isWayland && !useHelper) {
      if (!view.active) { tray?.destroy(); return; }
      tray ??= createTray({ Tray, Menu, nativeImage, t, onOpen: (target) => revealChat(target), onHide: () => setHidden(true) });
      tray.update(view);
      return;
    }
    if (!view.active) { visor?.hide(); drawn = null; insetReady = false; hideCount++; return; }
    if (visor && helper !== useHelper) { visor.close(); visor = null; drawn = null; insetReady = false; }
    if (tray && useHelper) { tray.destroy(); tray = null; }
    visor ??= useHelper ? createHelperVisor({ onAct: act, onFail: helperFailed }) : createVisor({ BrowserWindow, screen, platform, topInset: () => inset, position: prefs.glancePosition?.() ?? null, onMoved: moved, onContextMenu: showMenu });
    helper = useHelper;
    if (resolveInset && platform === "linux" && !insetReady) {
      if (probing !== hideCount) {
        const round = hideCount, target = visor;
        probing = round;
        Promise.resolve().then(() => resolveInset()).catch(() => null).then((top) => {
          if (probing === round) probing = null;
          if (round !== hideCount || visor !== target) { draw(); return; }
          inset = validInset(top) ?? inset;
          insetReady = true;
          target.setTopInset?.(inset);
          draw();
        });
      }
      return;
    }
    const next = payloadOf(), mark = JSON.stringify(next);
    if (mark === drawn && visor.visible()) return;
    drawn = mark;
    visor.render(next);
  }

  function run() {
    const win = page();
    // While minimized only the pill shows, so an ask waits as when Glance is hidden; Restore runs this again and it opens then.
    // The tray has no pill and no Restore, so there a saved Minimize holds nothing back and applies again once a visor shows.
    const out = step(model, feed, now(), { mainFocused: Boolean(win?.isFocused?.()), hidden: hidden || (minimized && showsVisor()) });
    model = out.state;
    view = out.view;
    if (view.openOn) openToken = view.openOn;
    else if (openToken && !view.entries.some((entry) => entry.ask?.requestId === openToken.requestId)) openToken = null;
    if (timer) clearTimer(timer);
    timer = view.nextAt === null ? null : setTimer(() => { timer = null; run(); }, Math.max(0, view.nextAt - now()) + 10);
    timer?.unref?.();
    draw();
  }

  function forget() {
    model = initialState();
    feed = null;
    openToken = null;
    run();
  }

  function watch(contents) {
    if (watched.has(contents)) return;
    watched.add(contents);
    const win = page();
    win?.on?.("blur", run);
    contents.on("did-start-navigation", (details) => { if (details?.isMainFrame && !details.isSameDocument) forget(); });
    contents.on("render-process-gone", forget);
    win?.once?.("closed", forget);
  }

  function relay(act) {
    const contents = contentsOf();
    if (!contents || contents.isLoadingMainFrame()) return Promise.resolve(false);
    const id = String(nextAct++);
    return new Promise((resolve) => {
      const wait = setTimer(() => { waiting.delete(id); resolve(false); }, ACT_WAIT_MS);
      wait?.unref?.();
      waiting.set(id, { contents, resolve, wait });
      contents.send("glance:act", { id, act });
    });
  }

  ipcMain.on("glance:feed", (event, raw) => {
    const origin = askingOrigin(event);
    if (!origin) return;
    if (hides(origin)) { if (feed) forget(); return; }
    const clean = validFeed(raw);
    if (!clean) return;
    avatars.reset(origin);
    watch(event.sender);
    feed = clean;
    run();
  });

  ipcMain.on("glance:acted", (event, answer) => {
    if (!askingOrigin(event) || !answer || typeof answer.id !== "string") return;
    const found = waiting.get(answer.id);
    if (!found || found.contents !== event.sender) return;
    waiting.delete(answer.id);
    clearTimer(found.wait);
    found.resolve(answer.ok === true);
  });

  async function act(raw) {
    if (!view) return false;
    if (raw?.kind === "restore") {
      if (!minimized) return false;
      setMinimized(false);
      return true;
    }
    const clean = cleanAct(raw);
    if (!clean || !actAllowed({ bots: view.entries }, clean)) return false;
    if (clean.kind === "open") {
      revealChat({ botId: clean.botId, threadId: clean.threadId });
      return true;
    }
    return relay(clean);
  }

  function helperFailed() {
    failures++;
    visor = null;
    insetReady = false;
    drawn = null;
    if (failures >= HELPER_FAILURES && !helperOff) {
      helperOff = true;
      try { onMinimizedChange(); } catch {}
    }
    run();
  }

  ipcMain.handle("glance-visor:act", (event, raw) => (fromVisor(event) ? act(raw) : false));

  ipcMain.handle("glance-visor:size", (event, size) => fromVisor(event) && visor?.setSize(size) === true);

  ipcMain.handle("glance-visor:drag", (event, request) => fromVisor(event) && visor?.drag?.(request) === true);

  /** True once the visor was dragged away from its default spot. */
  const positioned = () => (prefs.glancePosition?.() ?? null) !== null;

  function moved(position) {
    prefs.setGlancePosition?.(position);
    try { onPositionChange(); } catch {}
  }

  /** Back to the default spot, at once and after a restart. */
  function resetPosition() {
    prefs.setGlancePosition?.(null);
    visor?.setPosition?.(null);
    try { onPositionChange(); } catch {}
  }

  function setHidden(on) {
    hidden = on === true;
    prefs.setGlanceHidden(hidden);
    try { onHiddenChange(hidden); } catch {}
    try { contentsOf()?.send("glance:changed", { on: !hidden }); } catch {}
    run();
  }

  function setMinimized(on) {
    if ((on === true) === minimized) return;
    minimized = on === true;
    // An ask shown before Minimize is not handed on again: a visor page made while minimized never saw it,
    // and would open it at Restore even over the focused main window.
    if (minimized) openToken = null;
    prefs.setGlanceMinimized?.(minimized);
    run();
    try { onMinimizedChange(); } catch {}
  }

  function hideFromVisor() {
    setHidden(true);
    try { notify({ title: t("native.glance.offTitle"), body: t(trayHint() ? "native.glance.offBodyTray" : "native.glance.offBody") }); } catch {}
  }

  function showMenu(win) {
    if (hidden || !Menu?.buildFromTemplate) return;
    const template = glanceMenuTemplate({ minimized, t, onMinimize: () => setMinimized(true), onRestore: () => setMinimized(false), onHide: hideFromVisor,
      positioned: positioned(), onReset: resetPosition });
    Menu.buildFromTemplate(template).popup({ window: win });
  }

  ipcMain.handle("glance:state", fromPage("glance:state", () => ({ on: !hidden })));
  ipcMain.handle("glance:set", fromPage("glance:set", (on) => {
    if (typeof on === "boolean" && on === hidden) setHidden(!on);
    return { on: !hidden };
  }));

  return {
    hidden: () => hidden,
    setHidden,
    minimized: () => minimized,
    setMinimized,
    minimizable: showsVisor,
    positioned,
    resetPosition,
    relabel() { tray?.relabel(); },
    destroy() {
      if (timer) clearTimer(timer);
      visor?.close(); visor = null; tray?.destroy(); tray = null;
    },
  };
}

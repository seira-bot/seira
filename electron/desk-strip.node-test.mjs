import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { installDeskStrip } from "./desk-strip-main.mjs";
import { DESK_STRIP_LIMITS, validStripFeed } from "./desk-strip-model.mjs";
import { DESK_STRIP_CSP, DESK_STRIP_SCRIPT, deskStripPageHtml } from "./desk-strip-page.mjs";
import { createDeskStripWindow, deskStripBounds, isDeskStripWindow } from "./desk-strip-window.mjs";
import { personWindows } from "./single-instance.mjs";

const ORIGIN = "https://studio.example.com";
const labels = { strip: "Pinned bots", hide: "Hide", working: "Working", waiting: "Needs you", unread: "Unread" };
const bot = (id, extra = {}) => ({ botId: id, threadId: `t-${id}`, name: id, avatarUrl: null, color: "#123456", state: "idle", unread: false, ...extra });
const words = { "botDock.aria": labels.strip, "botDock.hide": labels.hide, "chat.activity.working": labels.working, "sidebar.preview.waiting": labels.waiting, "task.unread": labels.unread };
const feed = (...bots) => ({ version: 1, bots });

function world({ on = true, supported = true, focused = false, hides, picture } = {}) {
  const app = new EventEmitter(), handlers = { on: {}, handle: {} }, sent = [], saved = [], reveals = [], timers = [], fetched = [];
  let front = focused ? {} : null, hiddenByButton = 0, loading = false;
  const mainFrame = { url: `${ORIGIN}/` };
  const contents = Object.assign(new EventEmitter(), { mainFrame, isLoadingMainFrame: () => loading, getURL: () => `${ORIGIN}/x`, send: (channel, payload) => sent.push({ channel, payload }) });
  const stripContents = { mainFrame: { url: "data:text/html" } };
  const strips = [];
  installDeskStrip({
    app, ipcMain: { on: (c, f) => { handlers.on[c] = f; }, handle: (c, f) => { handlers.handle[c] = f; } }, screen: {}, nativeImage: { createFromBuffer: () => picture },
    BrowserWindow: { getFocusedWindow: () => front }, fetch: async (href) => { fetched.push(href); return { ok: Boolean(picture), arrayBuffer: async () => new ArrayBuffer(1) }; },
    getMainWindow: () => ({ isDestroyed: () => false, webContents: contents }), t: (key) => words[key], prefs: { deskStripOn: () => on, setDeskStripOn: (v) => saved.push(v) },
    revealChat: (target) => reveals.push(target), supported, onHidden: () => { hiddenByButton++; }, ...(hides ? { hides } : {}),
    setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: (id) => { timers[id - 1] = () => {}; },
    createWindow: () => { const strip = { views: [], shown: false, closed: false, show(v) { strip.views.push(v); strip.shown = true; }, hide() { strip.shown = false; }, close() { strip.closed = true; strip.shown = false; }, contents: () => stripContents }; strips.push(strip); return strip; },
  });
  const page = { sender: contents, senderFrame: mainFrame };
  return {
    app, contents, mainFrame, page, strips, saved, sent, reveals, fetched,
    hiddenByButton: () => hiddenByButton,
    loading(value) { loading = value; if (!value) contents.emit("did-stop-loading"); },
    front(value) { front = value ? {} : null; app.emit(value ? "browser-window-focus" : "browser-window-blur"); },
    wait() { for (const fn of timers.splice(0)) fn(); },
    send: (raw, event = page) => handlers.on["desk-strip:feed"](event, raw),
    call: (channel, value, event = page) => handlers.handle[channel](event, value),
    strip: { sender: stripContents, senderFrame: stripContents.mainFrame },
  };
}

test("the limits are the ones the page keeps to", () => {
  const source = readFileSync(new URL("../shared/desk-strip.ts", import.meta.url), "utf8");
  for (const [key, value] of Object.entries(DESK_STRIP_LIMITS)) assert.match(source, new RegExp(`${key}: ${value}\\b`));
});

test("only a name, a picture path, a colour and a mark pass: a message sent along stays behind", () => {
  const clean = validStripFeed({ ...feed(bot("a", { line: "secret words", ask: { title: "rm" }, messages: ["x"] })), extra: "secret words" });
  assert.deepEqual(clean, feed(bot("a")));
  assert.deepEqual(validStripFeed({ ...feed(bot("a")), labels: { working: "Call this number" } }), feed(bot("a")));
  assert.equal(validStripFeed(feed(bot("a", { name: "Ada\u202e\u0000" }))).bots[0].name, "Ada");
  assert.equal(validStripFeed(feed(bot("a", { avatarUrl: "https://evil.example/x.png" }))).bots[0].avatarUrl, null);
  assert.equal(validStripFeed(feed(bot("a", { color: "red;background:url(x)" }))).bots[0].color, null);
  assert.equal(validStripFeed(feed(bot("a"), bot("a"))).bots.length, 1);
});

test("a feed over the limit is refused, and a bot that breaks a limit or a type is left out", () => {
  for (const bad of [bot("b", { name: "x".repeat(81) }), bot("b", { name: "\u200b" }), bot("b", { state: "failed" }), bot("b", { unread: 1 }), null]) assert.deepEqual(validStripFeed(feed(bad, bot("a"))), feed(bot("a")));
  for (const bad of [null, {}, { ...feed(), version: 2 }, feed(...Array.from({ length: 41 }, (_, i) => bot(`b${i}`)))]) assert.equal(validStripFeed(bad), null);
});

test("it is off until the person turns it on, and then takes no feed", () => {
  const w = world({ on: false });
  w.send(feed(bot("a")));
  assert.equal(w.strips.length, 0);
  assert.deepEqual(w.call("desk-strip:state"), { on: false, supported: true });
  assert.deepEqual(w.call("desk-strip:set", true), { on: true, supported: true });
  assert.deepEqual(w.saved, [true]);
  assert.deepEqual(w.sent, [{ channel: "desk-strip:changed", payload: { on: true, supported: true } }]);
  w.send(feed(bot("a")));
  assert.equal(w.strips[0].shown, true);
  assert.deepEqual(w.strips[0].views[0], { bots: [{ botId: "a", name: "a", color: "#123456", state: "idle", unread: false, avatar: null }], labels });
  w.call("desk-strip:set", false);
  assert.equal(w.strips[0].closed, true);
});

test("a value that is not true or false changes nothing", () => {
  const w = world({ on: false });
  w.call("desk-strip:set", "yes");
  assert.deepEqual(w.saved, []);
});

test("where a window cannot stay above others it stays off, even with a saved choice", () => {
  const w = world({ on: true, supported: false });
  assert.deepEqual(w.call("desk-strip:set", true), { on: false, supported: false });
  w.send(feed(bot("a")));
  assert.equal(w.strips.length, 0);
});

test("it shows only while no window of the app has focus, and not for a moment between two of them", () => {
  const w = world({ focused: true });
  w.send(feed(bot("a")));
  assert.equal(w.strips.length, 0);
  w.front(false);
  assert.equal(w.strips.length, 0, "it waits: another window of the app may take the focus next");
  w.front(true);
  w.wait();
  assert.equal(w.strips.length, 0);
  w.front(false);
  w.wait();
  assert.equal(w.strips[0].shown, true);
  w.front(true);
  assert.equal(w.strips[0].shown, false);
});

test("a feed from a subframe, another page or a place left out of the app is ignored", () => {
  const w = world();
  w.send(feed(bot("a")), { sender: w.contents, senderFrame: { url: `${ORIGIN}/` } });
  w.send(feed(bot("a")), { sender: {}, senderFrame: w.mainFrame });
  w.send(feed(bot("a")), { sender: w.contents, senderFrame: null });
  assert.equal(w.strips.length, 0);
  assert.throws(() => w.call("desk-strip:set", false, { sender: {}, senderFrame: w.mainFrame }));
  const out = world({ hides: (origin) => origin === ORIGIN });
  out.send(feed(bot("a")));
  assert.equal(out.strips.length, 0);
});

test("a page that goes away takes its bots with it, and a closed window leaves no strip open", () => {
  const w = world();
  w.send(feed(bot("a")));
  w.contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  assert.equal(w.strips[0].shown, true);
  w.contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  assert.equal(w.strips[0].shown, false);
  w.send(feed(bot("a")));
  w.contents.emit("destroyed");
  assert.equal(w.strips[0].closed, true);
});

test("the strip opens only a bot it shows, and its hide button turns it off", () => {
  const w = world();
  w.send(feed(bot("a")));
  assert.equal(w.call("desk-strip-window:open", "a", w.page), false, "the main page is not the strip");
  assert.equal(w.call("desk-strip-window:open", "b", w.strip), false);
  assert.equal(w.call("desk-strip-window:open", "a", w.strip), true);
  assert.deepEqual(w.reveals, [{ botId: "a", threadId: "t-a" }]);
  assert.equal(w.call("desk-strip-window:hide", undefined, w.page), false);
  assert.equal(w.call("desk-strip-window:hide", undefined, w.strip), true);
  assert.deepEqual(w.saved, [false]);
  assert.equal(w.hiddenByButton(), 1);
});

test("a feed sent while the page loads is asked for again once it has loaded", () => {
  const w = world();
  w.loading(true);
  w.send(feed(bot("a")));
  assert.equal(w.strips.length, 0);
  w.loading(false);
  assert.deepEqual(w.sent, [{ channel: "desk-strip:changed", payload: { on: true, supported: true } }]);
  w.send(feed(bot("a")));
  assert.equal(w.strips[0].shown, true);
  w.contents.emit("did-stop-loading");
  assert.equal(w.sent.length, 1, "with a feed in hand it asks for nothing");
});

test("a page that crashed or shows another origin than its frame feeds nothing, and a frame inside it changes no switch", () => {
  const w = world();
  w.send(feed(bot("a")));
  w.contents.emit("render-process-gone");
  assert.equal(w.strips[0].shown, false);
  w.mainFrame.url = "https://other.example.com/";
  w.send(feed(bot("a")));
  assert.equal(w.strips[0].shown, false);
  assert.throws(() => w.call("desk-strip:set", false, { sender: w.contents, senderFrame: { url: `${ORIGIN}/` } }));
  assert.deepEqual(w.saved, []);
});

test("quitting takes the strip away at once", () => {
  const w = world();
  w.send(feed(bot("a")));
  w.app.emit("before-quit");
  assert.equal(w.strips[0].closed, true);
  w.front(false);
  w.wait();
  assert.equal(w.strips.length, 1, "the app's windows lose the focus as they close");
});

test("each picture of a full strip is fetched once", async () => {
  const picture = { isEmpty: () => false, resize: () => ({ toDataURL: () => "data:image/png;base64,AA==" }) };
  const w = world({ picture });
  w.send(feed(...Array.from({ length: DESK_STRIP_LIMITS.bots }, (_, i) => bot(`b${i}`, { avatarUrl: `/api/attachments/b${i}.png` }))));
  for (let turn = 0; turn < 50; turn++) await new Promise((done) => setImmediate(done));
  assert.equal(w.fetched.length, DESK_STRIP_LIMITS.bots);
  assert.ok(w.strips[0].views.at(-1).bots.every((entry) => entry.avatar));
});

test("a picture comes only from the page's own origin", () => {
  const w = world();
  w.send(feed(bot("a", { avatarUrl: "/api/attachments/ada.png" })));
  assert.deepEqual(w.fetched, [`${ORIGIN}/api/attachments/ada.png`]);
});

function fakeElectron() {
  const made = [];
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options; this.calls = []; this.visible = false; this.gone = false;
      this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: (fn) => { this.openHandler = fn; }, executeJavaScript: async (code) => { this.calls.push(code); } });
      made.push(this);
    }
    setAlwaysOnTop(...args) { this.top = args; }
    setVisibleOnAllWorkspaces(...args) { this.spaces = args; }
    setBounds(box) { this.box = box; }
    loadURL(url) { this.url = url; return Promise.resolve(); }
    isDestroyed() { return this.gone; }
    isVisible() { return this.visible; }
    showInactive() { this.visible = true; }
    show() { assert.fail("show() takes the focus"); }
    focus() { assert.fail("focus() takes the focus"); }
    hide() { this.visible = false; }
    destroy() { this.gone = true; this.emit("closed"); }
  }
  const screen = Object.assign(new EventEmitter(), { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 30, width: 1000, height: 600 } }) });
  return { BrowserWindow, screen, made };
}

test("the window never takes the focus, stays under full-screen apps on macOS, and can go nowhere", () => {
  const { BrowserWindow, screen, made } = fakeElectron();
  const strip = createDeskStripWindow({ BrowserWindow, screen, platform: "darwin" });
  strip.show({ bots: [bot("a")], labels });
  const [win] = made;
  assert.equal(win.options.focusable, false);
  assert.equal(win.options.type, "panel");
  assert.equal(win.options.show, false);
  assert.deepEqual({ ...win.options.webPreferences, preload: null }, { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, preload: null });
  assert.deepEqual(win.top, [true, "floating"]);
  assert.equal(win.spaces[1].visibleOnFullScreen, false);
  assert.deepEqual(win.openHandler(), { action: "deny" });
  let stopped = false;
  win.webContents.emit("will-navigate", { preventDefault: () => { stopped = true; } });
  assert.equal(stopped, true);
  assert.equal(win.visible, false, "nothing shows before the page has loaded");
  win.webContents.emit("did-finish-load");
  assert.equal(win.visible, true);
  assert.match(win.calls.at(-1), /^render\(/);
  assert.equal(isDeskStripWindow(win), true);
  assert.deepEqual(personWindows([win]), [], "a second start of the app must not raise the strip as its window");
  strip.hide();
  assert.equal(win.visible, false);
  strip.show({ bots: [bot("a")], labels });
  win.webContents.emit("render-process-gone");
  assert.equal(win.gone, true);
  assert.equal(screen.listenerCount("display-added"), 0);
  strip.show({ bots: [bot("a")], labels });
  assert.equal(made.length, 2);
});

test("it sits in the middle of the right edge and never grows past the work area", () => {
  const display = { workArea: { x: 100, y: 30, width: 1000, height: 600 } };
  assert.deepEqual(deskStripBounds(display, 2), { x: 1036, y: 263, width: 56, height: 134 });
  assert.deepEqual(deskStripBounds(display, 40), { x: 1036, y: 38, width: 56, height: 584 });
});

test("the page has no network source and never reads a name as markup", () => {
  assert.match(DESK_STRIP_CSP, /^default-src 'none'/);
  assert.ok(!/https?:|connect-src/.test(DESK_STRIP_CSP));
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML|document\.write|eval\(/.test(DESK_STRIP_SCRIPT));
  assert.ok(deskStripPageHtml().includes(DESK_STRIP_CSP));
});

/** Just enough of a page for the strip's script. */
function fakePage() {
  const element = (tag) => Object.assign(new EventEmitter(), {
    tag, children: [], attributes: {}, scrollTop: 0, textContent: "", title: "", style: { setProperty() {} },
    appendChild(child) { this.children.push(child); },
    replaceChildren(...children) { this.children = children; },
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener(name, listener) { this.on(name, listener); },
  });
  const byId = { strip: element("nav"), bots: element("ul"), hide: element("button") };
  return { byId, document: { createElement: element, getElementById: (id) => byId[id] } };
}

test("the page draws each bot, and its buttons ask main by bot id, beside the read-only bridge that Electron adds", () => {
  const { byId, document } = fakePage(), asked = [];
  const context = vm.createContext({ document });
  vm.runInContext("this.window = this", context);
  Object.defineProperty(context, "strip", { value: { open: (id) => asked.push(["open", id]), hide: () => asked.push(["hide"]) }, writable: false, configurable: false, enumerable: true });
  vm.runInContext(DESK_STRIP_SCRIPT, context);
  context.view = { bots: [{ ...bot("ada"), name: "Ada", state: "waiting", unread: true, avatar: null }, { ...bot("ben"), name: "<b>Ben", avatar: null }], labels };
  vm.runInContext("render(view)", context);
  assert.equal(byId.strip.attributes["aria-label"], "Pinned bots");
  assert.equal(byId.hide.title, "Hide");
  const buttons = byId.bots.children.map((item) => item.children[0]);
  assert.deepEqual(buttons.map((button) => button.title), ["Ada \u00b7 Needs you \u00b7 Unread", "<b>Ben"]);
  buttons[1].emit("click");
  byId.hide.emit("click");
  assert.deepEqual(asked, [["open", "ben"], ["hide"]]);
});

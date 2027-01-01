import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { createPdfMaker, installPdfMaker, isPdfWindow } from "./pdf-window.mjs";
import { personWindows } from "./single-instance.mjs";

const PAGE = "seira-pdf://page/";

/** `draw(page)`: what printing gives, once the window has loaded the page. */
function desktop(draw = async (page) => Buffer.from(`pdf of ${page}`)) {
  const log = { partitions: [], windows: [], languages: null, permission: {}, request: null, page: null };
  const own = {
    setSpellCheckerLanguages: (languages) => { log.languages = languages; },
    setPermissionRequestHandler: (handler) => { log.permission.request = handler; },
    setPermissionCheckHandler: (handler) => { log.permission.check = handler; },
    webRequest: { onBeforeRequest: (handler) => { log.request = handler; } },
    protocol: { handle: (scheme, handler) => { assert.equal(scheme, "seira-pdf"); log.page = handler; } },
  };
  class FakeWindow {
    constructor(options) {
      this.options = options;
      this.gone = false;
      this.webContents = Object.assign(new EventEmitter(), {
        loadURL: async (url) => { this.loaded = url; this.text = await (await log.page()).text(); },
        printToPDF: (print) => { this.print = print; return draw(this.text, this); },
      });
      log.windows.push(this);
    }
    isDestroyed() { return this.gone; }
    destroy() { this.gone = true; }
  }
  const session = { fromPartition: (partition) => { log.partitions.push(partition); return own; } };
  return { log, BrowserWindow: FakeWindow, session };
}

const cancelled = (log, url) => { let answer; log.request({ url }, (given) => { answer = given; }); return answer.cancel; };

/** The app asked by its windows. Each PDF is ready only once `finish(page)` says so. */
function asked() {
  const ready = new Map(), { log, ...deps } = desktop((page) => new Promise((resolve) => { ready.set(page, () => resolve(Buffer.from(page))); }));
  let handler;
  installPdfMaker({ ...deps, ipcMain: { handle: (channel, given) => { assert.equal(channel, "desktop:html-to-pdf"); handler = given; } }, allowed: (event) => event.foreign !== true });
  const finish = async (page) => { while (!ready.has(page)) await turn(); ready.get(page)(); };
  return { log, deps, finish, ask: (event, page) => handler(event, page), window: () => ({ sender: new EventEmitter() }) };
}
const GONE = ["destroyed", "did-navigate", "render-process-gone"];

test("draws the page in a hidden window without scripts, a preload or permissions, in a session that is never saved", async () => {
  const { log, ...deps } = desktop();
  assert.equal(String(await createPdfMaker(deps)("<p>Plan</p>")), "pdf of <p>Plan</p>");
  const [win] = log.windows;
  assert.equal(win.options.show, false);
  const { session, ...preferences } = win.options.webPreferences;
  assert.ok(session);
  assert.deepEqual(preferences, { javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, spellcheck: false });
  assert.ok(log.partitions.every((partition) => !partition.startsWith("persist:")));
  assert.equal(log.permission.check(), false);
  log.permission.request(null, "media", (granted) => assert.equal(granted, false));
  assert.equal(win.loaded, PAGE);
  assert.equal(win.print.pageSize, "A4");
});

test("the window loads its own page and nothing else: no server, no local file, no other page of the app", async () => {
  const { log, ...deps } = desktop();
  await createPdfMaker(deps)("<p>Plan</p>");
  assert.equal(cancelled(log, PAGE), false);
  for (const url of ["https://example.com/", "http://127.0.0.1:8787/api/bots", "file:///etc/passwd", "seira-pdf://page/other", "seira-pdf://other/", "chrome://version/", "ws://127.0.0.1/"]) {
    assert.equal(cancelled(log, url), true, url);
  }
  assert.deepEqual(log.languages, [], "a session with a language fetches its dictionary");
  let stayed = false;
  log.windows[0].webContents.emit("will-frame-navigate", { preventDefault: () => { stayed = true; } });
  assert.equal(stayed, true, "a page that sends itself elsewhere stays");
});

test("makes one PDF at a time, and never shows one page in the place of another", async () => {
  let open = 0, most = 0;
  const { log, ...deps } = desktop(async (page) => {
    most = Math.max(most, ++open);
    await turn();
    open--;
    return Buffer.from(page);
  });
  const make = createPdfMaker(deps);
  assert.deepEqual((await Promise.all([make("one"), make("two"), make("three")])).map(String), ["one", "two", "three"]);
  assert.equal(most, 1);
  assert.ok(log.windows.every((win) => win.gone));
  assert.equal(new Set(log.partitions).size, 1);
  assert.equal(await (await log.page()).text(), "", "the last page is not kept");
});

test("a page that fails, hangs or crashes ends with an error and no window, and the next one is made", async () => {
  const { log, ...deps } = desktop((page, win) => {
    if (page === "crash") queueMicrotask(() => win.webContents.emit("render-process-gone", {}, { reason: "oom" }));
    if (page === "crash" || page === "hang") return new Promise(() => {});
    return page === "fail" ? Promise.reject(new Error("printing failed")) : Promise.resolve(Buffer.from(page));
  });
  const make = createPdfMaker({ ...deps, maxMs: 20 });
  await assert.rejects(make("fail"), /printing failed/);
  await assert.rejects(make("hang"), /took too long/);
  await assert.rejects(make("crash"), /could not be made/);
  assert.equal(String(await make("fine")), "fine");
  assert.equal(log.windows.length, 4);
  assert.ok(log.windows.every((win) => win.gone));
});

test("refuses anything but a page of a sensible size, without a window", async () => {
  const { log, ...deps } = desktop();
  const make = createPdfMaker(deps);
  for (const page of [undefined, "", { html: "x" }, "x".repeat(92_000_001), "密".repeat(31_000_000)]) await assert.rejects(make(page), /can't be made into a PDF/);
  assert.equal(log.windows.length, 0);
});

test("a session that could not be closed off is not used for the next page either", async () => {
  const { log, ...deps } = desktop(), own = deps.session.fromPartition(""), close = own.setPermissionCheckHandler;
  own.setPermissionCheckHandler = () => { throw new Error("no lock"); };
  const make = createPdfMaker(deps);
  await assert.rejects(make("one"), /no lock/);
  await assert.rejects(make("two"), /no lock/);
  assert.equal(log.windows.length, 0);
  own.setPermissionCheckHandler = close;
  assert.equal(String(await make("three")), "pdf of three");
  assert.equal(log.permission.check(), false);
  assert.equal(cancelled(log, "https://example.com/"), true);
});

test("makes one PDF for a window at a time, and refuses its second page instead of keeping it", async () => {
  const { log, finish, ask, window } = asked(), one = window(), two = window();
  const first = ask(one, "first"), other = ask(two, "other");
  for (let time = 0; time < 3; time++) await assert.rejects(ask(one, "second"), /not ready yet/);
  await assert.rejects(ask(two, "second"), /not ready yet/, "a page that waits for its turn counts too");
  await finish("first");
  assert.equal(String(await first), "first");
  const again = ask(one, "again");
  await finish("other");
  await finish("again");
  assert.deepEqual((await Promise.all([other, again])).map(String), ["other", "again"]);
  assert.deepEqual(log.windows.map((win) => win.text), ["first", "other", "again"]);
});

for (const gone of GONE) {
  test(`lets a page go at once when the window that asked is gone (${gone}), and makes the next one`, async () => {
    const { log, finish, ask, window } = asked(), one = window(), two = window(), three = window();
    const drawn = ask(one, "drawn"), waiting = ask(two, "waiting"), last = ask(three, "last");
    while (log.windows.length < 1) await turn();
    two.sender.emit(gone);
    await assert.rejects(waiting, /no longer asked for/, "while the first is still being made");
    one.sender.emit(gone);
    await assert.rejects(drawn, /no longer asked for/);
    assert.equal(log.windows[0].gone, true);
    const again = ask(two, "again");
    await finish("last");
    await finish("again");
    assert.deepEqual((await Promise.all([last, again])).map(String), ["last", "again"]);
    assert.deepEqual(log.windows.slice(1).map((win) => win.text), ["last", "again"], "the page that waited was never drawn");
    for (const { sender } of [one, two, three]) for (const name of GONE) assert.equal(sender.listenerCount(name), 0);
  });
}

test("keeps nothing of a page whose window is gone, also while another one is being made", async () => {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc"), used = () => { collect(); return process.memoryUsage().heapUsed / 1e6; };
  const { log, finish, ask, window } = asked(), one = window(), two = window();
  const drawn = ask(one, "drawn");
  while (log.windows.length < 1) await turn();
  const before = used(), waiting = assert.rejects(ask(two, "x".repeat(50_000_000)), /no longer asked for/);
  assert.ok(used() - before > 40, "the page takes memory while it waits");
  two.sender.emit("did-navigate");
  await waiting;
  await turn();
  assert.ok(used() - before < 10, "and none once its window is gone");
  await finish("drawn");
  await drawn;
});

test("refuses a page that could have a host's name looked up, or that holds another page", async () => {
  const { log, ...deps } = desktop();
  const make = createPdfMaker(deps);
  for (const page of ['<link rel="dns-prefetch" href="https://example.test">', "<LINK\nrel=preconnect>", "<link/rel=icon>", '<iframe srcdoc="&lt;link&gt;"></iframe>', "<frame src=x>", "<object data=x>", "<embed src=x>"]) {
    await assert.rejects(make(`<!DOCTYPE html><p>Plan</p>${page}`), /can't be made into a PDF/, page);
  }
  assert.equal(log.windows.length, 0);
  // The words of a document are escaped, and a link in it is an `a`.
  assert.equal(String(await make('<p>About &lt;link&gt;, <a href="https://example.test">linked</a></p>')).startsWith("pdf of"), true);
});

test("answers only this app's own window, and its window is none of the person's", async () => {
  const { log, deps, finish, ask, window } = asked();
  await assert.rejects(ask({ ...window(), foreign: true }, "<p>Plan</p>"), /only for this app's own window/);
  assert.equal(log.windows.length, 0);
  const made = ask(window(), "<p>Plan</p>");
  await finish("<p>Plan</p>");
  assert.equal(String(await made), "<p>Plan</p>");
  const person = new deps.BrowserWindow({});
  assert.equal(isPdfWindow(log.windows[0]), true);
  assert.deepEqual(personWindows([log.windows[0], person]), [person]);
});

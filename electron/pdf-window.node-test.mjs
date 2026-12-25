import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";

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
  for (const page of [undefined, "", { html: "x" }, "x".repeat(100_000_001)]) await assert.rejects(make(page), /can't be made into a PDF/);
  assert.equal(log.windows.length, 0);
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
  const { log, ...deps } = desktop();
  let handler;
  installPdfMaker({ ...deps, ipcMain: { handle: (channel, given) => { assert.equal(channel, "desktop:html-to-pdf"); handler = given; } }, allowed: (event) => event.own === true });
  assert.throws(() => handler({ own: false }, "<p>Plan</p>"), /only for this app's own window/);
  assert.equal(log.windows.length, 0);
  assert.equal(String(await handler({ own: true }, "<p>Plan</p>")), "pdf of <p>Plan</p>");
  const person = new deps.BrowserWindow({});
  assert.equal(isPdfWindow(log.windows[0]), true);
  assert.deepEqual(personWindows([log.windows[0], person]), [person]);
});

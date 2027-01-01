// Turns a page the app wrote, such as a document, into a PDF: the page goes in as text and the file's bytes come out.
const SCHEME = "seira-pdf";
const PAGE = `${SCHEME}://page/`;
/** Bytes of one page. The largest that the server makes has 90.7 million: a document's pictures, 60 MB at most, are inside
 * its page. */
const MAX_PAGE = 92_000_000;
/** A page of this app has none of these. For a link's hint Chromium looks up the name of a host, which no request handler
 * can refuse, and the others hold a page that can have such a link. */
const FOREIGN = /<(?:link|i?frame|object|embed)\b/i;
const MAX_MS = 60_000;
/** What tells that the page which asked for a PDF is gone: its window closed, shows another page, or crashed. */
const GONE = ["destroyed", "did-navigate", "render-process-gone"];

const windows = new WeakSet();

/** Waits for all of these and keeps no result. A callback written beside a page holds that page in memory for as long as it
 * waits, so this one stands here. */
const over = (...jobs) => Promise.allSettled(jobs).then(() => {});

/** Whether this window only draws a PDF. It never shows, and no person opened it. */
export function isPdfWindow(win) {
  return windows.has(win);
}

/** Security: the page can come from a server, so it is drawn in a hidden window without scripts, preload or permissions,
 * and nothing in it reaches the network. Its session is kept in memory only, answers the page's one address and refuses
 * every other request, local files too. */
export function createPdfMaker({ BrowserWindow, session, maxMs = MAX_MS }) {
  let own = null;
  let page = "";
  let last = Promise.resolve();

  const closedSession = () => {
    if (own) return own;
    const closed = session.fromPartition(SCHEME);
    // Chromium fetches a spell-check dictionary for a new session, unless the session has no language.
    closed.setSpellCheckerLanguages([]);
    closed.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    closed.setPermissionCheckHandler(() => false);
    closed.webRequest.onBeforeRequest((details, callback) => callback({ cancel: details.url !== PAGE }));
    closed.protocol.handle(SCHEME, () => new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } }));
    // Kept only now, so a session that lacks one of these never draws a page.
    own = closed;
    return own;
  };

  async function make(html, left) {
    const win = new BrowserWindow({
      show: false,
      webPreferences: { session: closedSession(), javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, spellcheck: false },
    });
    windows.add(win);
    const contents = win.webContents;
    // A page that sends itself elsewhere stays. Its request is refused anyway, but printing fails when that happens meanwhile.
    contents.on("will-frame-navigate", (event) => event.preventDefault());
    let timer;
    try {
      page = html;
      const stopped = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Making the PDF took too long.")), maxMs);
        contents.once("render-process-gone", () => reject(new Error("The PDF could not be made.")));
      });
      const drawn = contents.loadURL(PAGE).then(() => contents.printToPDF({ pageSize: "A4", printBackground: true, generateTaggedPDF: true, generateDocumentOutline: true }));
      return await Promise.race([drawn, stopped, left]);
    } finally {
      clearTimeout(timer);
      page = "";
      if (!win.isDestroyed()) win.destroy();
    }
  }

  /** The PDF of one page. One is made at a time: a page with many pictures takes a lot of memory. Once `left` rejects,
   * nobody waits for this one any more: it is stopped, or never made, and its page is let go at once. */
  return async (html, left = new Promise(() => {})) => {
    if (typeof html !== "string" || !html || Buffer.byteLength(html) > MAX_PAGE || FOREIGN.test(html)) throw new Error("This page can't be made into a PDF.");
    const before = last, made = Promise.race([before, left]).then(() => make(html, left));
    last = over(before, made);
    return made;
  };
}

/** `allowed(event)`: whether the app's own window asks. A document can be open from any place that window shows, and the
 * page only gets back the PDF of what it sent. */
export function installPdfMaker({ ipcMain, BrowserWindow, session, allowed }) {
  const make = createPdfMaker({ BrowserWindow, session }), waiting = new WeakSet();
  ipcMain.handle("desktop:html-to-pdf", async (event, html) => {
    if (!allowed(event)) throw new Error("A PDF is made only for this app's own window.");
    const { sender } = event;
    // Security: the page can come from a server, and each page kept here takes memory. So a window has one at a time.
    if (waiting.has(sender)) throw new Error("The last PDF of this window is not ready yet.");
    waiting.add(sender);
    let leave;
    const left = new Promise((_resolve, reject) => { leave = () => reject(new Error("This PDF is no longer asked for.")); });
    for (const gone of GONE) sender.once(gone, leave);
    try {
      return await make(html, left);
    } finally {
      for (const gone of GONE) sender.off(gone, leave);
      waiting.delete(sender);
    }
  });
}

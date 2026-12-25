// Turns a page the app wrote, such as a document, into a PDF: the page goes in as text and the file's bytes come out.
const SCHEME = "seira-pdf";
const PAGE = `${SCHEME}://page/`;
/** Characters of one page. A document's pictures are inside its page. */
const MAX_PAGE = 100_000_000;
/** A page of this app has none of these. For a link's hint Chromium looks up the name of a host, which no request handler
 * can refuse, and the others hold a page that can have such a link. */
const FOREIGN = /<(?:link|i?frame|object|embed)\b/i;
const MAX_MS = 60_000;

const windows = new WeakSet();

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
    own = session.fromPartition(SCHEME);
    // Chromium fetches a spell-check dictionary for a new session, unless the session has no language.
    own.setSpellCheckerLanguages([]);
    own.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    own.setPermissionCheckHandler(() => false);
    own.webRequest.onBeforeRequest((details, callback) => callback({ cancel: details.url !== PAGE }));
    own.protocol.handle(SCHEME, () => new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } }));
    return own;
  };

  async function make(html) {
    page = html;
    const win = new BrowserWindow({
      show: false,
      webPreferences: { session: closedSession(), javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, spellcheck: false },
    });
    windows.add(win);
    const contents = win.webContents;
    let timer;
    try {
      const stopped = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Making the PDF took too long.")), maxMs);
        contents.once("render-process-gone", () => reject(new Error("The PDF could not be made.")));
      });
      const drawn = contents.loadURL(PAGE).then(() => contents.printToPDF({ pageSize: "A4", printBackground: true, generateTaggedPDF: true, generateDocumentOutline: true }));
      return await Promise.race([drawn, stopped]);
    } finally {
      clearTimeout(timer);
      page = "";
      if (!win.isDestroyed()) win.destroy();
    }
  }

  /** The PDF of one page. One is made at a time: a page with many pictures takes a lot of memory. */
  return (html) => {
    if (typeof html !== "string" || !html || html.length > MAX_PAGE || FOREIGN.test(html)) return Promise.reject(new Error("This page can't be made into a PDF."));
    const made = last.then(() => make(html));
    last = made.catch(() => {});
    return made;
  };
}

/** `allowed(event)`: whether the app's own window asks. A document can be open from any place that window shows, and the
 * page only gets back the PDF of what it sent. */
export function installPdfMaker({ ipcMain, BrowserWindow, session, allowed }) {
  const make = createPdfMaker({ BrowserWindow, session });
  ipcMain.handle("desktop:html-to-pdf", (event, html) => {
    if (!allowed(event)) throw new Error("A PDF is made only for this app's own window.");
    return make(html);
  });
}

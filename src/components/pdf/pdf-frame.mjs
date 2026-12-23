// Runs inside the inner sandboxed frame, after PDF.js, as text that pdf-document.ts puts in the page. It must not import anything.
// Security: no scripting sandbox, no form or link layer and no XFA is ever created, so what a file holds of those is inert.
const pdfjs = globalThis.pdfjsLib;
/** Enough above and below the screen that a page is drawn before it scrolls in. */
const AHEAD = "800px 0px";
/** Phones refuse a larger canvas and show it blank. */
const MAX_CANVAS_PIXELS = 16_000_000;
/** An A4 scan at 600 dots per inch. A larger image is left out of its page. */
const MAX_IMAGE_PIXELS = 36_000_000;
/** A page can claim to be thousands of times taller than wide. */
const MAX_PAGE_HEIGHT = 6_000;

const list = document.getElementById("pages");
/** The frame around this one runs no script; the app is the window around both. */
const app = parent.parent;
const tell = (message) => app.postMessage(message, "*");
const asked = new Map();
let nextId = 1;

/** PDF.js asks here for a decoder or a character map; the app answers from the files that it carries. */
class AppFiles {
  fetch({ filename }) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      asked.set(id, { resolve, reject });
      tell({ type: "file", id, name: filename });
    });
  }
}

function fail(reason) {
  const kind = reason?.name === "PasswordException" ? "password" : reason?.message === "pages" ? "pages" : "failed";
  tell({ type: "failed", reason: kind });
}

async function open({ data, worker, maxPages, labels }) {
  const url = URL.createObjectURL(new Blob([worker], { type: "text/javascript" }));
  const engine = new Worker(url);
  engine.addEventListener("error", fail);
  pdfjs.GlobalWorkerOptions.workerPort = engine;
  const pdf = await pdfjs.getDocument({
    data,
    BinaryDataFactory: AppFiles,
    useWorkerFetch: false,
    enableXfa: false,
    maxImageSize: MAX_IMAGE_PIXELS,
    canvasMaxAreaInBytes: MAX_CANVAS_PIXELS * 4,
    verbosity: 0,
  }).promise;
  if (pdf.numPages > maxPages) throw new Error("pages");
  const first = await pdf.getPage(1);
  show(pdf, first.getViewport({ scale: 1 }), labels);
}

function show(pdf, firstSize, labels) {
  const pages = Array.from({ length: pdf.numPages }, (_, index) => {
    const box = document.createElement("div");
    box.className = "page";
    box.setAttribute("role", "img");
    box.setAttribute("aria-label", labels.page.replace("{page}", String(index + 1)).replace("{total}", String(pdf.numPages)));
    return { number: index + 1, box, size: firstSize, near: false, task: null, run: 0 };
  });
  const width = () => Math.max(1, list.clientWidth);
  const scaleOf = (size) => Math.min(width() / size.width, MAX_PAGE_HEIGHT / size.height);
  const place = (page) => {
    const scale = scaleOf(page.size);
    page.box.style.width = `${page.size.width * scale}px`;
    page.box.style.height = `${page.size.height * scale}px`;
  };
  const clear = (page) => {
    page.run++;
    page.task?.cancel();
    page.task = null;
    page.box.replaceChildren();
  };
  const draw = async (page) => {
    clear(page);
    const run = page.run;
    try {
      const source = await pdf.getPage(page.number);
      if (run !== page.run) return;
      page.size = source.getViewport({ scale: 1 });
      place(page);
      const scale = scaleOf(page.size);
      const area = page.size.width * page.size.height * scale * scale;
      const viewport = source.getViewport({ scale: scale * Math.min(devicePixelRatio || 1, Math.sqrt(MAX_CANVAS_PIXELS / area)) });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      page.task = source.render({ canvas, viewport });
      await page.task.promise;
      if (run !== page.run) return;
      page.box.replaceChildren(canvas);
    } catch {
      if (run !== page.run) return;
      const note = document.createElement("p");
      note.textContent = labels.pageFailed;
      page.box.replaceChildren(note);
    }
    tell({ type: "shown" });
  };

  for (const page of pages) place(page);
  list.replaceChildren(...pages.map((page) => page.box));
  const byBox = new Map(pages.map((page) => [page.box, page]));
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const page = byBox.get(entry.target);
      if (page.near === entry.isIntersecting) continue;
      page.near = entry.isIntersecting;
      if (page.near) void draw(page);
      else clear(page);
    }
  }, { rootMargin: AHEAD });
  for (const page of pages) observer.observe(page.box);

  let drawnAt = width();
  let timer = 0;
  new ResizeObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (width() === drawnAt) return;
      drawnAt = width();
      for (const page of pages) {
        place(page);
        if (page.near) void draw(page);
      }
    }, 150);
  }).observe(list);
}

let opened = false;
addEventListener("message", (event) => {
  if (event.source !== app) return;
  const message = event.data;
  if (message?.type === "open" && !opened) {
    opened = true;
    open(message).catch(fail);
  } else if (message?.type === "file") {
    const waiting = asked.get(message.id);
    asked.delete(message.id);
    if (message.data) waiting?.resolve(message.data);
    else waiting?.reject(new Error("not carried"));
  }
});
if (pdfjs) tell({ type: "ready" });
else fail();

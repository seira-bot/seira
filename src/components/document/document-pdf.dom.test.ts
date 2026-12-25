// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { exportPdf, pdfWay } from "./document-pdf";

const DOC = "doc_0123456789abcdef", titled = (title: string) => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title></head><body><p>Bread</p></body></html>`;
let page: string, status: number, asked: string[], saved: Array<{ name: string; blob: Blob }>;
beforeEach(() => {
  page = titled("Brief");
  status = 200;
  asked = [];
  saved = [];
  vi.stubGlobal("fetch", async (path: string) => { asked.push(path); return new Response(page, { status }); });
  vi.stubGlobal("print", () => { throw new Error("the app's own window must not print"); });
  let blob: Blob;
  vi.spyOn(URL, "createObjectURL").mockImplementation((made) => { blob = made as Blob; return "blob:made"; });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved.push({ name: this.download, blob }); });
  document.title = "Seira";
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.ogb;
  document.body.replaceChildren();
});

/** The hidden frame once it is there, with `print` in place of the browser's own. happy-dom loads it by itself. As in
 * Chrome, printing asked for while the load event runs starts only after it. */
async function printing(print: () => void, page = new EventTarget()): Promise<HTMLIFrameElement> {
  let loading = false;
  document.addEventListener("load", () => { loading = true; setTimeout(() => { loading = false; }); }, { capture: true });
  vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue(Object.assign(page, { print: () => { if (loading) setTimeout(print); else print(); } }) as unknown as Window);
  return vi.waitFor(() => { const found = document.querySelector<HTMLIFrameElement>("iframe[data-print-page]"); expect(found).not.toBeNull(); return found!; });
}

it("saves the file in the desktop app, named after the title that the page was made with", async () => {
  const htmlToPdf = vi.fn(async () => new Uint8Array([37, 80, 68, 70]));
  window.ogb = { htmlToPdf } as unknown as typeof window.ogb;
  expect(pdfWay()).toBe("file");
  page = titled("Q4 plan: &quot;draft&quot; &amp; more");
  await exportPdf(DOC);
  expect(asked).toEqual([`/api/documents/${DOC}/print`]);
  expect(htmlToPdf).toHaveBeenCalledExactlyOnceWith(page);
  expect(saved.map(({ name, blob }) => [name, blob.type, blob.size])).toEqual([["Q4 plan draft & more.pdf", "application/pdf", 4]]);
  expect(document.querySelector("iframe")).toBeNull();
  page = titled("  ");
  await exportPdf(DOC);
  expect(saved.at(-1)!.name).toBe("document.pdf");
});

it("prints from a frame that runs no script in a browser, under the document's name for as long as it asks", async () => {
  expect(pdfWay()).toBe("print");
  const titles: string[] = [], done = exportPdf(DOC), frame = await printing(() => titles.push(document.title));
  await done;
  expect(titles).toEqual(["Brief"]);
  expect(document.title).toBe("Seira");
  expect(frame.getAttribute("srcdoc")).toBe(page);
  expect(frame.getAttribute("sandbox")!.split(" ").sort()).toEqual(["allow-modals", "allow-same-origin"]);
  expect(saved).toEqual([]);

  await exportPdf(DOC);
  expect(frame.isConnected).toBe(false);
  expect(document.querySelectorAll("iframe")).toHaveLength(1);
});

it.each([["the frame", true], ["this window, as in Safari,", false]])("takes the printed page away once %s says it is printed and the person is back", async (_who, own) => {
  const inside = new EventTarget(), done = exportPdf(DOC), frame = await printing(() => {}, inside);
  await done;
  window.dispatchEvent(new Event("pointermove"));
  expect(frame.isConnected).toBe(true);
  (own ? inside : window).dispatchEvent(new Event("afterprint"));
  // A phone reads the page again until its print window closes, and nothing reaches this window before that.
  expect(frame.isConnected).toBe(true);
  window.dispatchEvent(new Event("pointerdown"));
  expect(document.querySelector("iframe")).toBeNull();
});

it("offers nothing where neither works, and saves nothing when the page or the PDF can't be made", async () => {
  vi.stubGlobal("print", undefined);
  expect(pdfWay()).toBeNull();
  window.ogb = { htmlToPdf: async () => { throw new Error("no"); } } as unknown as typeof window.ogb;
  await expect(exportPdf(DOC)).rejects.toThrow("no");
  status = 404;
  await expect(exportPdf(DOC)).rejects.toThrow();
  expect(saved).toEqual([]);
});

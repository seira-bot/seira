import { exportName, saveBlob } from "../whiteboard/whiteboard-export";

/** How this window gives a PDF. The desktop app saves the file itself. A browser, and an older desktop app, opens the
 * print window, where the person picks Save as PDF. Null where neither works. */
export function pdfWay(): "file" | "print" | null {
  if (window.ogb?.htmlToPdf) return "file";
  return typeof window.print === "function" ? "print" : null;
}

/** Takes the page that was printed last out of this window. */
let clear = (): void => {};

/** Prints a page from a hidden frame. Security: the frame runs no script, and this window only asks it to print. */
async function printPage(html: string, title: string): Promise<void> {
  // The last page is still here when the browser never said that it was printed.
  clear();
  const frame = document.createElement("iframe"), gone = new AbortController();
  clear = () => { gone.abort(); frame.remove(); };
  frame.dataset.printPage = "";
  frame.title = title;
  frame.tabIndex = -1;
  frame.setAttribute("aria-hidden", "true");
  frame.setAttribute("sandbox", "allow-same-origin allow-modals");
  // Not display: none, since some browsers print nothing then.
  frame.style.cssText = "position:fixed;top:0;left:-200vw;width:100vw;height:100vh;border:0";
  frame.srcdoc = html;
  // Chrome puts printing off until the load event is over, and this window's title would be back by then.
  const loaded = new Promise((done) => frame.addEventListener("load", () => setTimeout(done), { once: true }));
  document.body.append(frame);
  await loaded;
  // Some phones read the page again when another paper is picked, until their print window closes. Nothing reaches this
  // window before that, so the page goes at the first sign that the person is back.
  const printed = () => { for (const sign of ["pointermove", "pointerdown", "keydown"]) window.addEventListener(sign, clear, { signal: gone.signal }); };
  // Safari runs no listener on a frame without scripts, and tells this window too.
  for (const told of [window, frame.contentWindow!]) told.addEventListener("afterprint", printed, { signal: gone.signal });
  // Some browsers name the file after this window, others after the frame.
  const own = document.title;
  document.title = title;
  try {
    frame.contentWindow!.print();
  } finally {
    document.title = own;
  }
}

/** Saves a document as a PDF, or opens the print window with it. */
export async function exportPdf(documentId: string): Promise<void> {
  const answer = await fetch(`/api/documents/${encodeURIComponent(documentId)}/print`);
  if (!answer.ok) throw new Error("print page");
  const html = await answer.text();
  // The title as the page has it. It can be newer than the one on screen, since a rename is saved just before this.
  const { title } = new DOMParser().parseFromString(html.slice(0, html.indexOf("</title>") + 8), "text/html");
  if (!window.ogb?.htmlToPdf) return printPage(html, title);
  saveBlob(new Blob([await window.ogb.htmlToPdf(html)], { type: "application/pdf" }), exportName(title, "pdf", "document"));
}

import { exportName, saveBlob } from "../whiteboard/whiteboard-export";

/** How this window gives a PDF. The desktop app saves the file itself. A browser, and an older desktop app, opens the
 * print window, where the person picks Save as PDF. Null where neither works. */
export function pdfWay(): "file" | "print" | null {
  if (window.ogb?.htmlToPdf) return "file";
  return typeof window.print === "function" ? "print" : null;
}

/** Prints a page from a hidden frame. Security: the frame runs no script, and this window only asks it to print. */
async function printPage(html: string, title: string): Promise<void> {
  // The last one stays until now: some browsers still read it after they were asked to print.
  document.querySelector("iframe[data-print-page]")?.remove();
  const frame = document.createElement("iframe");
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
export async function exportPdf(documentId: string, title: string): Promise<void> {
  const answer = await fetch(`/api/documents/${encodeURIComponent(documentId)}/print`);
  if (!answer.ok) throw new Error("print page");
  const html = await answer.text();
  if (!window.ogb?.htmlToPdf) return printPage(html, title);
  saveBlob(new Blob([await window.ogb.htmlToPdf(html)], { type: "application/pdf" }), exportName(title, "pdf", "document"));
}

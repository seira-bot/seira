// The page that draws a PDF: everything in it is the app's own, and the file reaches it only as bytes in a message.

/** Security: exactly this token. With allow-same-origin the frame could call the app's API as the person. */
export const PDF_FRAME_SANDBOX = "allow-scripts";
export const PDF_MAX_BYTES = 25 * 1024 * 1024;
export const PDF_MAX_PAGES = 1_000;

/** Security: no address to load anything from. The app hands over the engine, the file and any decoder that it asks for.
 * A policy can't stop WebRTC, so this keeps out what a file asks for, not a taken-over engine that wants to call out. */
export function pdfFrameCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' 'wasm-unsafe-eval'`,
    `style-src 'nonce-${nonce}'`,
    "worker-src blob:",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

const STYLE = `
html { color-scheme: light; overflow: auto scroll; background: #e7e7ea; }
body { width: max-content; min-width: 100%; box-sizing: border-box; margin: 0; padding: 12px; }
.page { margin: 0 auto 12px; background: #fff; box-shadow: 0 1px 4px rgb(0 0 0 / 0.25); overflow: hidden; }
.page canvas { display: block; width: 100%; height: 100%; }
.page p { margin: 0; padding: 24px; text-align: center; font: 14px system-ui, sans-serif; color: #444; }
`;

/** `library` and `frame` are the app's own scripts, never text from the file. Security: the page that draws sits in a
 * second frame, because a policy doesn't stop a frame from navigating itself, but the one around it does. */
export function pdfFrameDocument({ library, frame, nonce }: { library: string; frame: string; nonce: string }): string {
  const policy = `<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="${pdfFrameCsp(nonce)}"><meta charset="utf-8">`;
  const script = (source: string) => `<script type="module" nonce="${nonce}">${source}</script>`;
  const inner = `${policy}<meta name="viewport" content="width=device-width,initial-scale=1"><style nonce="${nonce}">${STYLE}</style>`
    + `<div id="pages"></div>${script(library)}${script(frame)}`;
  return `${policy}<style nonce="${nonce}">body { margin: 0; } iframe { display: block; width: 100%; height: 100vh; border: 0; }</style>`
    + `<iframe sandbox="${PDF_FRAME_SANDBOX}" srcdoc="${inner.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`;
}

/** Not crypto.randomUUID: a page over plain http doesn't have it. */
export function pdfFrameNonce(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type PdfFailure = "engine" | "size" | "signature" | "password" | "pages" | "failed";

/** Why the bytes don't go to the engine at all, or null. Readers accept a header within the first 1,024 bytes. */
export function pdfRefusal(data: Uint8Array): PdfFailure | null {
  if (data.byteLength > PDF_MAX_BYTES) return "size";
  const head = new TextDecoder("latin1").decode(data.subarray(0, 1_024));
  return head.includes("%PDF-") ? null : "signature";
}

import { describe, expect, it } from "vitest";
import { frame, library, pdfEngineFile, worker } from "./pdf-engine";
import { PDF_FRAME_SANDBOX, PDF_MAX_BYTES, pdfFrameCsp, pdfFrameDocument, pdfFrameNonce, pdfRefusal } from "./pdf-document";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("the PDF frame's page", () => {
  it("runs scripts without the app's origin, and has no source to fetch from", () => {
    expect(PDF_FRAME_SANDBOX).toBe("allow-scripts");
    expect(pdfFrameCsp("n")).toBe("default-src 'none'; script-src 'nonce-n' 'wasm-unsafe-eval'; style-src 'nonce-n'; worker-src blob:; base-uri 'none'; form-action 'none'");
  });

  it("starts with the policy, and nothing in the engine ends a script early", () => {
    const nonce = pdfFrameNonce();
    expect(nonce).toMatch(/^[0-9a-f]{32}$/);
    const start = `<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="${pdfFrameCsp(nonce)}">`;
    const page = pdfFrameDocument({ library: "1 && 2", frame: "'3'", nonce });
    expect(page.startsWith(start)).toBe(true);
    // The frame around the one that draws runs nothing, and the inner one starts with the same policy.
    expect(page.replace(/ srcdoc="[^"]*"/, "")).not.toContain("<script");
    expect(page).toContain(`<iframe sandbox="allow-scripts" srcdoc="${start.replaceAll('"', "&quot;")}`);
    expect(page).toContain("1 &amp;&amp; 2");
    for (const source of [library, frame]) expect(source).not.toMatch(/<\/script|<!--/i);
  });

  it("gives the worker as a classic script", () => {
    expect(worker).toContain("globalThis.pdfjsWorker");
    expect(worker).not.toMatch(/import\.meta|\bexport\s*\{/);
  });

  it("hands over only the files that PDF.js brings", async () => {
    for (const name of ["../../../etc/passwd", "/api/bots", "constructor", "", null, {}]) expect(await pdfEngineFile(name)).toBeNull();
  });

  it("refuses what isn't a PDF or is too large before the engine sees it", () => {
    expect(pdfRefusal(bytes("%PDF-1.7"))).toBeNull();
    expect(pdfRefusal(bytes(`${" ".repeat(900)}%PDF-1.7`))).toBeNull();
    expect(pdfRefusal(bytes(`${" ".repeat(1_100)}%PDF-1.7`))).toBe("signature");
    expect(pdfRefusal(new Uint8Array())).toBe("signature");
    const large = new Uint8Array(PDF_MAX_BYTES + 1);
    large.set(bytes("%PDF-1.7"));
    expect(pdfRefusal(large)).toBe("size");
    expect(pdfRefusal(large.subarray(1))).toBe("signature");
  });
});

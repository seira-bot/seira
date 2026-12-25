// PdfFrame, built as the app builds it, in a real Chrome, with files made to get out of the frame.
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { serveStatic } from "../../../server/static-files.ts";
import { findChrome, launchPipeChrome, type ChromePage, type PipeChrome } from "../../../server/testing/chrome-pipe.ts";
import { removeTempDir } from "../../../server/testing/cleanup.ts";
import { hostTimeout } from "../../../server/testing/host-timeout.ts";

const chrome = findChrome();
const root = fileURLToPath(new URL("../../../", import.meta.url));

describe("the PDF frame in a real browser runs where CI promises it", () => {
  it.skipIf(!process.env.CI || process.platform === "win32")("finds Chrome on this CI runner", () => {
    expect(chrome, "Google Chrome is preinstalled on GitHub's runners").toBeTruthy();
  });
});

/** A PDF of these numbered objects; the first is the catalog. */
function pdf(objects: string[]): string {
  let text = "%PDF-1.7\n";
  const offsets = objects.map((body, index) => {
    const at = text.length;
    text += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const start = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}`;
  return `${text}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
}
const stream = (body: string, dictionary = "") => `<< /Length ${body.length} ${dictionary} >>\nstream\n${body}\nendstream`;
const RED = "1 0 0 rg 0 0 400 400 re f";
/** One square page, drawn by `content`. */
const onePage = (content: string, { catalog = "", page = "", more = [] as string[] } = {}) => pdf([
  `<< /Type /Catalog /Pages 2 0 R ${catalog} >>`,
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Contents 4 0 R ${page} >>`,
  stream(content),
  ...more,
]);

describe.skipIf(!chrome)("the PDF frame in a real browser", () => {
  let dir = "";
  let site: Server;
  let outside: Server;
  let browser: PipeChrome;
  let page: ChromePage;
  let base = "";
  let away = "";
  let missing: RegExp | null = null;
  const loaded: string[] = [];
  const escaped: string[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "seira-pdf-frame-"));
    // Resolved beside this file, so that the packages it imports are found.
    const entry = join(root, "src/components/pdf/e2e-entry.ts");
    const source = `
      import { createElement } from "react";
      import { flushSync } from "react-dom";
      import { createRoot } from "react-dom/client";
      import { AttachedFileChip } from "@/components/AttachmentPreview";
      import { PdfFrame } from "@/components/pdf/PdfFrame";
      const root = createRoot(document.body.appendChild(document.createElement("main")));
      let key = 0;
      window.change_ = (text) => root.render(createElement(PdfFrame, { key, name: "report.pdf", data: Uint8Array.from(text, (c) => c.charCodeAt(0)) }));
      window.open_ = (text) => { key++; change_(text); };
      const real = window.fetch;
      window.asked = [];
      window.answers = [];
      window.fetch = (url, init) => {
        if (!String(url).startsWith("/api/")) return real(url, init);
        const body = JSON.parse(init.body);
        asked.push(body.listFolder ? "save" : "open");
        const answer = body.listFolder ? "no copy" : answers.shift();
        if (answer === undefined) return new Promise(() => {});
        if (answer === null) return Promise.reject(new TypeError("offline"));
        if (typeof answer === "number") return Promise.resolve(new Response(new Uint8Array(answer)));
        return Promise.resolve(answer.startsWith("%PDF")
          ? new Response(Uint8Array.from(answer, (c) => c.charCodeAt(0)))
          : new Response(JSON.stringify({ error: answer }), { status: 403 }));
      };
      window.chip_ = (...next) => {
        answers = next;
        // Done before this returns, so that a test never presses the last file's button.
        flushSync(() => root.render(createElement(AttachedFileChip, { key: ++key, file: { name: "report.pdf", path: "/workspace/report.pdf", private: true }, message: { threadId: "t", messageId: "m" } })));
      };
    `;
    await build({
      root, configFile: false, logLevel: "error", publicDir: false,
      plugins: [{ name: "entry", resolveId: (id) => id === entry ? id : null, load: (id) => id === entry ? source : null }],
      resolve: { alias: { "@": join(root, "src") } },
      build: { outDir: join(dir, "site"), emptyOutDir: true, rollupOptions: { input: entry, output: { entryFileNames: "entry.js" } } },
    });
    // The component's height comes from the app's stylesheet.
    writeFileSync(join(dir, "site", "index.html"), `<!doctype html><style>body{margin:0}main>div,iframe{width:400px;height:500px;border:0}dialog{box-sizing:border-box;width:440px;max-width:none;margin:0;border:0}</style><body><script type="module" src="/entry.js"></script>`);
    site = createServer((req, res) => {
      loaded.push(req.url!);
      if (missing?.test(req.url!) || !serveStatic(res, new URL(req.url!, "http://x").pathname, join(dir, "site"))) res.writeHead(404).end();
    });
    outside = createServer((req, res) => {
      escaped.push(`${req.method} ${req.url}`);
      if (req.url !== "/endless") res.end();
    });
    for (const server of [site, outside]) await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
    away = `http://127.0.0.1:${(outside.address() as AddressInfo).port}/`;
    browser = await launchPipeChrome(chrome!, []);
  }, hostTimeout(120_000));

  afterAll(async () => {
    await browser?.close();
    for (const server of [site, outside]) {
      if (!server) continue;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (dir) await removeTempDir(dir);
  });

  beforeEach(async () => {
    page = await browser.page();
    await page.navigate(base);
    await page.loaded(base);
    loaded.length = escaped.length = 0;
    missing = null;
  });

  /** Opens the file and gives the failure's text, or "" once its first page is drawn. */
  async function open(text: string): Promise<string> {
    return await page.evaluate<string>(`(async () => {
      open_(${JSON.stringify(text)});
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const alert = document.querySelector("[role=alert]");
        if (alert) return alert.textContent;
        if (document.querySelector("iframe") && !document.querySelector("[role=status]")) return "";
      }
    })()`, 40_000);
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 1_000));

  it("draws a page, in a frame that the app can't read and that can't read the app", async () => {
    expect(await open(onePage(RED))).toBe("");
    expect(await page.colours([[200, 200]])).toEqual([[255, 0, 0]]);
    expect(await page.evaluate("document.querySelector('iframe').contentDocument === null")).toBe(true);
  });

  it("runs no script and no action of a file, and sends no request for it", async () => {
    const action = (js: string) => `<< /S /JavaScript /JS (${js}) >>`;
    const attempt = `app.launchURL\\("${away}js"\\); this.submitForm\\("${away}form"\\); this.getURL\\("${away}url"\\)`;
    expect(await open(onePage(`${RED} /Out Do`, {
      catalog: `/OpenAction ${action(attempt)} /AA << /WC << /S /URI /URI (${away}close) >> >> /Names << /JavaScript << /Names [(a) ${action(attempt)}] >> >> /AcroForm << /Fields [5 0 R] /NeedAppearances true /XFA 7 0 R >>`,
      page: `/AA << /O << /S /URI /URI (${away}open) >> >> /Annots [5 0 R 6 0 R] /Resources << /XObject << /Out 8 0 R >> >>`,
      more: [
        `<< /Type /Annot /Subtype /Widget /FT /Tx /T (field) /V (text) /Rect [0 200 400 400] /AA << /Fo ${action(attempt)} >> >>`,
        `<< /Type /Annot /Subtype /Link /Rect [0 0 400 200] /A << /S /URI /URI (${away}link) >> >>`,
        stream(`<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/"><template><script contentType="application/x-javascript">app.launchURL("${away}xfa")</script></template></xdp:xdp>`),
        `<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceRGB /Length 0 /F << /FS /URL /F (${away}image) >> >>\nstream\n\nendstream`,
      ],
    }))).toBe("");
    expect(await page.colours([[200, 200]])).toEqual([[255, 0, 0]]);
    for (const y of [100, 300]) await page.click(200, y);
    await settle();
    expect(escaped).toEqual([]);
    expect(await page.evaluate("[location.href, document.querySelectorAll('iframe').length]")).toEqual([base, 1]);
  });

  it("asks the app for a character map, and for the decoder of a scan", async () => {
    expect(await open(onePage(`${RED} 0 g BT /F 40 Tf 40 200 Td <65E5672C> Tj ET /Scan Do`, {
      page: "/Resources << /Font << /F 5 0 R >> /XObject << /Scan 8 0 R >> >>",
      more: [
        "<< /Type /Font /Subtype /Type0 /BaseFont /Ryumin-Light /Encoding /UniJIS-UTF16-H /DescendantFonts [6 0 R] >>",
        "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /Ryumin-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> /FontDescriptor 7 0 R >>",
        "<< /Type /FontDescriptor /FontName /Ryumin-Light /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 >>",
        stream("not a scan", "/Type /XObject /Subtype /Image /Width 8 /Height 8 /BitsPerComponent 1 /ColorSpace /DeviceGray /Filter /JBIG2Decode"),
      ],
    }))).toBe("");
    expect(loaded.filter((path) => /UniJIS-UTF16-H.*\.bcmap$/.test(path))).toHaveLength(1);
    expect(loaded.filter((path) => /jbig2.*\.wasm$/.test(path))).toHaveLength(1);
  });

  it("says why a file isn't shown", async () => {
    expect(await open("<script>alert(1)</script>")).toBe("This file isn't a PDF.");
    expect(await open("%PDF-1.7\nnothing else")).toBe("This PDF can't be shown. It may be damaged.");
    const many = pdf(["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Count 1001 /Kids [${"3 0 R ".repeat(1_001)}] >>`, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 9 9] >>"]);
    expect(await open(many)).toBe("This PDF has too many pages for a preview (1000 at most).");
    expect(escaped).toEqual([]);
  });

  it("keeps the frame from showing another page, also one that never finishes loading", async () => {
    await page.evaluate(`fetch("${away}control", { mode: "no-cors" }).then(() => 1)`);
    expect(escaped).toEqual(["GET /control"]);
    expect(await open(onePage(RED))).toBe("");
    await page.evaluate(`void (document.querySelector("iframe").contentWindow[0].location = "${away}endless")`);
    await settle();
    expect(escaped).toEqual(["GET /control"]);
  });

  it("shows the newest file when it changes while the last one opens", async () => {
    const failed = await page.evaluate<number[]>(`(async () => {
      const failed = [], sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      for (let wait = 0; wait <= 80; wait += 5) {
        open_("%PDF-1.7 broken");
        await sleep(wait);
        change_(${JSON.stringify(onePage(RED))});
        const end = Date.now() + 5_000;
        do await sleep(20); while (document.querySelector("[role=status]") && Date.now() < end);
        if (document.querySelector("[role=status],[role=alert]")) failed.push(wait);
      }
      return failed;
    })()`, 60_000);
    expect(failed).toEqual([]);
    expect(await page.colours([[200, 200]])).toEqual([[255, 0, 0]]);
  }, hostTimeout(90_000));

  describe("opened from a chat", () => {
    const TWO = pdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 800] /Contents 4 0 R >>",
      stream("1 0 0 rg 0 0 400 800 re f"),
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 800] /Contents 6 0 R >>",
      stream("0 0 1 rg 0 0 400 800 re f"),
    ]);
    const chip = (...answers: unknown[]) => page.evaluate(`chip_(${answers.map((answer) => JSON.stringify(answer)).join()})`);
    const press = (label: string) => page.evaluate(`document.querySelector('[aria-label="${label}"]').click()`);
    /** Waits until `expression` is true in the page. */
    const until = (expression: string) => expect.poll(() => page.evaluate(expression), { timeout: 10_000 }).toBe(true);
    const text = (value: string) => until(`document.querySelector("dialog")?.innerText.includes(${JSON.stringify(value)}) ?? false`);
    const closed = "!document.querySelector('dialog') && !document.querySelector('iframe')";
    const focusFrame = async () => {
      const [x, y] = await page.evaluate<[number, number]>("(() => { const box = document.querySelector('iframe').getBoundingClientRect(); return [box.x + 100, box.y + 100]; })()");
      await page.click(x, y);
      await until("document.activeElement?.tagName === 'IFRAME'");
    };

    it("opens by name, and counts pages, zooms and closes from inside the frame", async () => {
      await chip(TWO);
      await until("!!document.querySelector('[aria-label=\"Preview: report.pdf\"]')");
      await press("Preview: report.pdf");
      await text("Page 1 of 2");
      await page.key("-");
      await text("75%");
      await press("Zoom in");
      await text("100%");
      await press("Zoom in");
      await text("125%");
      await press("Fit to width. Zoom is 125%.");
      await text("100%");
      await focusFrame();
      await page.key("-");
      await text("75%");
      await page.key("0");
      await text("100%");
      await page.key("+");
      await text("125%");
      await page.key("End");
      await text("Page 2 of 2");
      await page.key("Escape");
      await until(closed);
      expect(await page.evaluate("document.activeElement.getAttribute('aria-label')")).toBe("Preview: report.pdf");
    });

    it("takes a zoom key as soon as the page number shows", async () => {
      await chip(TWO);
      await until("!!document.querySelector('[aria-label=\"Preview: report.pdf\"]')");
      await page.evaluate(`void new MutationObserver((_, watcher) => {
        if (!document.querySelector("dialog")?.innerText.includes("Page 1 of 2")) return;
        watcher.disconnect();
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "-", bubbles: true }));
      }).observe(document.body, { childList: true, subtree: true, characterData: true })`);
      await press("Preview: report.pdf");
      await text("Page 1 of 2");
      await text("75%");
    });

    it("draws the page larger, and the same place stays in the middle", async () => {
      await chip(TWO);
      await until("!!document.querySelector('[aria-label=\"Preview: report.pdf\"]')");
      await press("Preview: report.pdf");
      await text("Page 1 of 2");
      await focusFrame();
      await page.key("End");
      await text("Page 2 of 2");
      for (let i = 0; i < 6; i++) await page.key("+");
      await text("400%");
      await settle();
      expect(await page.evaluate("document.querySelector('dialog').innerText.includes('Page 2 of 2')")).toBe(true);
      const at = await page.evaluate<[number, number]>("(() => { const box = document.querySelector('iframe').getBoundingClientRect(); return [Math.round(box.x + 5), Math.round(box.y + 100)]; })()");
      expect(await page.colours([at])).toEqual([[0, 0, 255]]);
    });

    it("closes with Escape and with Close while the file loads", async () => {
      for (const close of [() => page.key("Escape"), () => press("Close preview")]) {
        await chip();
        await until("!!document.querySelector('[aria-label=\"Preview: report.pdf\"]')");
        await press("Preview: report.pdf");
        await text("Opening PDF…");
        expect(await page.evaluate("document.querySelector('dialog').innerText.includes('Save a copy of report.pdf')")).toBe(true);
        await close();
        await until(closed);
      }
    });

    it("keeps Save and Retry under every failure, and Retry opens the file", async () => {
      const failures: Array<[unknown, string]> = [
        [null, "Check your connection"],
        ["That file is gone.", "That file is gone."],
        [25 * 1024 * 1024 + 1, "too large for a preview (25 MB at most)"],
        ["%PDF-1.7 broken", "It may be damaged."],
      ];
      await chip(...failures.map(([answer]) => answer), onePage(RED));
      await until("!!document.querySelector('[aria-label=\"Preview: report.pdf\"]')");
      await press("Preview: report.pdf");
      const button = (label: string) => page.evaluate(`[...document.querySelectorAll("dialog button")].find((one) => one.textContent === "${label}").click()`);
      for (const [, reason] of failures) {
        await text(reason);
        await button("Save a copy of report.pdf");
        await text("no copy");
        await button("Retry");
      }
      await text("Page 1 of 1");
      expect(await page.evaluate("asked.filter((one) => one === 'save').length")).toBe(failures.length);
    });

    it("blames the connection, not the file, when a part of the app doesn't load, and still saves", async () => {
      // Another host name, because the browser keeps the files that the other tests loaded.
      const fresh = base.replace("127.0.0.1", "localhost");
      for (const part of [/PdfFilePreview/, /pdf-engine/]) {
        await page.navigate("about:blank");
        await page.loaded("about:blank");
        missing = part;
        await page.navigate(fresh);
        await page.loaded(fresh);
        await chip(onePage(RED));
        await until("!!document.querySelector('[aria-label=\"Preview: report.pdf\"]')");
        await press("Preview: report.pdf");
        await text("Could not open this PDF. Check your connection");
        await text("Save a copy of report.pdf");
        expect(loaded.some((path) => part.test(path))).toBe(true);
      }
    });
  });
});

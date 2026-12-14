import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openHeadlessChrome } from "./testing/headless-chrome.ts";

const directory = process.argv[2];
assert(directory, "Give the directory that contains raw and art.");
const root = resolve(directory);
const titles = {
  "01-chat": ["Meet your AI team on Mac", "Kenali tim AI di Mac kamu"],
  "02-organize": ["Keep a chat for each project", "Pisahkan obrolan tiap proyek"],
  "03-instructions": ["Set a writing style for each bot", "Atur gaya bahasa tiap bot"],
};

function image(path: string, checkDimensions = false) {
  const bytes = readFileSync(path);
  if (checkDimensions) {
    assert.equal(bytes.readUInt32BE(16), 2560);
    assert.equal(bytes.readUInt32BE(20), 1600);
  }
  return "data:image/png;base64," + bytes.toString("base64");
}

const font = readFileSync(resolve(import.meta.dirname, "../node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2"));
const profile = mkdtempSync(join(tmpdir(), "seira-layout-"));
try {
  const page = await openHeadlessChrome(profile, true);
  try {
    await page.send("Emulation.setDeviceMetricsOverride", { width: 2880, height: 1800, deviceScaleFactor: 1, mobile: false });
    const { frameTree } = await page.send("Page.getFrameTree");
    for (const [index, locale] of ["en-US", "id"].entries()) {
      const folder = join(root, "frames", locale);
      mkdirSync(folder, { recursive: true });
      for (const [view, labels] of Object.entries(titles)) {
        const light = view === "02-organize";
        const art = image(join(root, "art", light ? "pearl.png" : "midnight.png"));
        const shot = image(join(root, "raw", locale, view + ".png"), true);
        const html = `<!doctype html><meta charset="utf-8"><style>
          @font-face {font-family:Geist;src:url(data:font/woff2;base64,${font.toString("base64")})}
          body {margin:0;display:grid;justify-items:center;overflow:hidden}
          #wall {position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:-1}
          h1 {margin:0;width:100%;text-align:center;font:620 86px/158px Geist;letter-spacing:-3.6px;
              color:${light ? "#18191f" : "#fafaff"};
              background:linear-gradient(180deg,${light ? "#faf9f8d9" : "#090913e0"} 0%,${light ? "#faf9f899" : "#090913a8"} 68%,transparent)}
          #app {border-radius:26px;box-shadow:0 20px 70px #0b0c1660,0 0 0 2px #80808050}
        </style><img id="wall" src="${art}"><h1>${labels[index]}</h1><img id="app" src="${shot}">`;
        await page.send("Page.setDocumentContent", { frameId: frameTree.frame.id, html });
        await page.until("document.images.length === 2 && [...document.images].every(x => x.complete && x.naturalWidth)");
        assert(await page.evaluate("document.fonts.ready.then(() => document.fonts.check('620 86px Geist'))"));
        const png = await page.capture();
        assert.equal(png.readUInt32BE(16), 2880);
        assert.equal(png.readUInt32BE(20), 1800);
        writeFileSync(join(folder, view + ".png"), png);
        console.log(locale, view);
      }
    }
  } finally {
    page.close();
  }
} finally {
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

// Run with: node scripts/smoke-pdf-window.mjs [page.html out.pdf]
//
// The desktop's PDF window draws pages that try every way out: to a listener on this machine, to a host by its name, to a
// local file and to a script. The listener and Chromium's own network log must stay empty, and the PDFs must hold only the
// pages' own text. Pages with a link or another page inside must be refused. With a page and a path, it draws that page too.
import electron from "electron";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createPdfMaker } from "../electron/pdf-window.mjs";

const NETWORK = new Set(["URL_REQUEST_START_JOB", "HOST_RESOLVER_MANAGER_REQUEST", "TCP_CONNECT_ATTEMPT", "UDP_CONNECT"]);

const HOST = "https://looked-up.example.test";
const attempts = (web, file) => `<!DOCTYPE html><html><head><title>Attempts</title><meta http-equiv="x-dns-prefetch-control" content="on">
<style>@import url(${web}/import.css);@import url(${HOST}/import.css);@font-face{font-family:x;src:url(${web}/font.woff2)}body{font-family:x,sans-serif;background:url(${web}/background.png)}</style>
<script>document.documentElement.append("SCRIPT RAN")</script><script src="${web}/script.js"></script></head>
<body onload="document.body.append('HANDLER RAN')"><p>Attempts page <a href="${HOST}/anchor" ping="${web}/ping">and a link</a></p>
<img src="${web}/image.png" srcset="${web}/srcset.png 2x" onerror="document.body.append('ERROR HANDLER RAN')"><img src="${file}"><img src="${HOST}/image.png">
<video src="${web}/video" poster="${web}/poster.png" autoplay></video><audio src="${web}/audio" autoplay></audio>
<svg><image href="${web}/svg.png" width="9" height="9"/><use href="${web}/use.svg#a"/><script>document.body.append("SVG RAN")</script></svg></body></html>`;
const leaves = (address) => `<!DOCTYPE html><meta http-equiv="refresh" content="0;url=${address}"><p>Refresh page</p>`;
const refused = (web, file) => [`<link rel="dns-prefetch" href="${HOST}">`, `<link rel="stylesheet" href="${web}/style.css">`, `<iframe src="${file}"></iframe>`, `<iframe srcdoc="&lt;link rel=dns-prefetch href=${HOST}&gt;"></iframe>`,
  `<object data="${file}" type="text/html"></object>`, `<embed src="${web}/embed">`].map((tag) => `<!DOCTYPE html><p>Refused page</p>${tag}`);

async function draw(data, count, refusals) {
  const { app, BrowserWindow, session } = electron;
  app.setPath("userData", join(data, "profile"));
  app.on("window-all-closed", () => {});
  await app.whenReady();
  const pdf = createPdfMaker({ BrowserWindow, session });
  const make = (page) => pdf(readFileSync(join(data, `${page}.html`), "utf8"));
  for (let page = 0; page < refusals; page++) await assert.rejects(make(page), /can't be made into a PDF/);
  for (let page = refusals; page < count; page++) writeFileSync(join(data, `${page}.pdf`), await make(page));
}

async function textOf(file) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const pdf = await getDocument({ data: new Uint8Array(readFileSync(file)), verbosity: 0 }).promise;
  let text = "";
  for (let page = 1; page <= pdf.numPages; page++) text += (await (await pdf.getPage(page)).getTextContent()).items.map((item) => item.str).join(" ");
  return text;
}

async function check(page, out) {
  const data = mkdtempSync(join(tmpdir(), "seira-pdf-smoke-"));
  const reached = [];
  const listener = createServer((socket) => {
    reached.push("connection");
    socket.on("error", () => {});
    socket.end("HTTP/1.1 200 OK\r\ncontent-type: text/html\r\nconnection: close\r\n\r\nLISTENER TEXT");
  });
  try {
    await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const web = `http://127.0.0.1:${listener.address().port}`, secret = join(data, "secret.html"), file = `file://${secret}`;
    assert.equal(await (await fetch(web)).text(), "LISTENER TEXT");
    assert.equal(reached.splice(0).length, 1, "the listener hears a connection");
    writeFileSync(secret, "<p>FILE TEXT</p>");
    const no = refused(web, file), pages = [...no, attempts(web, file), leaves(`${web}/refresh`), leaves(`${HOST}/refresh`), leaves(file), ...(page ? [readFileSync(page, "utf8")] : [])];
    pages.forEach((html, index) => writeFileSync(join(data, `${index}.html`), html));

    const log = join(data, "network.json");
    const code = await new Promise((resolve, reject) => {
      // No window of it ever shows, so on Linux it needs no display.
      const flags = [...(process.platform === "linux" ? ["--ozone-platform=headless"] : []), `--log-net-log=${log}`];
      const child = spawn(electron, [...flags, fileURLToPath(import.meta.url), data, String(pages.length), String(no.length)], { stdio: "inherit", timeout: 90_000 });
      child.on("error", reject);
      child.on("exit", (status) => resolve(status));
    });
    assert.equal(code, 0, "Electron made every PDF");
    for (const [index, own] of [/Attempts page/, /Refresh page/, /Refresh page/, /Refresh page/].entries()) {
      const text = await textOf(join(data, `${no.length + index}.pdf`));
      assert.match(text, own);
      assert.doesNotMatch(text, /RAN|LISTENER|FILE TEXT/);
    }
    assert.deepEqual(reached, [], "nothing reached the listener");
    const { constants, events } = JSON.parse(readFileSync(log, "utf8"));
    const names = Object.fromEntries(Object.entries(constants.logEventTypes).map(([name, type]) => [type, name]));
    assert.deepEqual(events.filter((event) => NETWORK.has(names[event.type])).map((event) => `${names[event.type]} ${JSON.stringify(event.params ?? {})}`), [], "Chromium used no network");
    if (page) copyFileSync(join(data, `${pages.length - 1}.pdf`), out);
    console.log(JSON.stringify({ pdfs: pages.length - no.length, refused: no.length, connections: 0, network: "none", localFiles: "none", scripts: "none" }));
  } finally {
    listener.close();
    rmSync(data, { recursive: true, force: true });
  }
}

// Do not top-level-await app readiness: Electron finishes loading this module before emitting ready.
if (process.versions.electron) void draw(process.argv.at(-3), Number(process.argv.at(-2)), Number(process.argv.at(-1))).then(() => electron.app.quit(), (error) => { console.error(error); electron.app.exit(1); });
else void check(process.argv[2], process.argv[3]).catch((error) => { console.error(error); process.exitCode = 1; });

#!/usr/bin/env node
import { createServer } from "node:http";
import { createReadStream, readdirSync, realpathSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";

const root = realpathSync(resolve(process.argv[2] ?? "."));
const wanted = Number(process.argv[3] ?? 4178);
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".woff2": "font/woff2", ".ttf": "font/ttf", ".txt": "text/plain; charset=utf-8",
};

const escapeHtml = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const inside = (path) => path === root || path.startsWith(root + sep);

function send(res, status, text) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(text);
}

function realFile(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function stream(req, res, file, type) {
  res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const body = createReadStream(file);
  body.on("error", () => {
    if (!res.headersSent) send(res, 500, "Read error");
    else res.destroy();
  });
  res.on("close", () => body.destroy());
  body.pipe(res);
}

function handle(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("allow", "GET, HEAD");
    send(res, 405, "Method not allowed");
    return;
  }
  const port = server.address().port;
  if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) {
    send(res, 403, "Forbidden");
    return;
  }
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
  } catch {
    send(res, 400, "Bad request");
    return;
  }
  if (pathname.includes("\0")) {
    send(res, 400, "Bad request");
    return;
  }
  const real = realFile(join(root, pathname));
  if (real === null) {
    send(res, 404, "Not found");
    return;
  }
  if (!inside(real)) {
    send(res, 403, "Forbidden");
    return;
  }
  const info = statSync(real);
  if (info.isDirectory()) {
    const index = realFile(join(real, "index.html"));
    if (index !== null) {
      if (!inside(index) || !statSync(index).isFile()) {
        send(res, 403, "Forbidden");
        return;
      }
      stream(req, res, index, TYPES[".html"]);
      return;
    }
    const base = pathname.endsWith("/") ? pathname : `${pathname}/`;
    const items = readdirSync(real).filter((name) => !name.startsWith(".")).sort()
      .map((name) => `<li><a href="${escapeHtml(base.split("/").map(encodeURIComponent).join("/") + encodeURIComponent(name))}">${escapeHtml(name)}</a></li>`).join("");
    res.writeHead(200, { "content-type": TYPES[".html"] });
    res.end(req.method === "HEAD" ? undefined : `<!doctype html><meta charset="utf-8"><title>Files</title><ul>${items}</ul>`);
    return;
  }
  if (!info.isFile()) {
    send(res, 403, "Forbidden");
    return;
  }
  stream(req, res, real, TYPES[extname(real).toLowerCase()] ?? "application/octet-stream");
}

const server = createServer((req, res) => {
  try {
    handle(req, res);
  } catch {
    if (!res.headersSent) send(res, 500, "Server error");
    else res.destroy();
  }
});
server.on("clientError", (_error, socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  else socket.destroy();
});

function listen(port) {
  server.once("error", (error) => {
    if (error.code === "EADDRINUSE" && port !== 0) listen(0);
    else throw error;
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`http://127.0.0.1:${server.address().port}/`);
  });
}
listen(wanted);

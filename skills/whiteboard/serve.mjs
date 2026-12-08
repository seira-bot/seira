#!/usr/bin/env node
import { createServer } from "node:http";
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";

const root = resolve(process.argv[2] ?? ".");
const wanted = Number(process.argv[3] ?? 4178);
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".woff2": "font/woff2", ".ttf": "font/ttf", ".txt": "text/plain; charset=utf-8",
};

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const target = normalize(join(root, decodeURIComponent(url.pathname)));
  if (target !== root && !target.startsWith(root + sep)) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  if (!existsSync(target)) {
    res.writeHead(404).end("Not found");
    return;
  }
  if (statSync(target).isDirectory()) {
    const index = join(target, "index.html");
    if (existsSync(index)) {
      res.writeHead(200, { "content-type": TYPES[".html"] });
      createReadStream(index).pipe(res);
      return;
    }
    const base = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
    const items = readdirSync(target).filter((name) => !name.startsWith(".")).sort()
      .map((name) => `<li><a href="${base}${encodeURIComponent(name)}">${name}</a></li>`).join("");
    res.writeHead(200, { "content-type": TYPES[".html"] });
    res.end(`<!doctype html><meta charset="utf-8"><title>Files</title><ul>${items}</ul>`);
    return;
  }
  res.writeHead(200, { "content-type": TYPES[extname(target).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-store" });
  createReadStream(target).pipe(res);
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

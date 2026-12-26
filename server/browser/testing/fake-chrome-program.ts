// FakeChrome as a program that a real server starts: it answers on --remote-debugging-pipe as Chrome does and keeps the
// cookies it is given. `cookieFile` holds them after each change, so a test can read what reached the browser.
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { chromeFingerprint, identityFile } from "../chrome/calibrate.ts";
import { FAKE_IDENTITY, FakeChrome } from "./fake-chrome.ts";
import { pipeTransport } from "../cdp/transport.ts";

/** Writes an executable that runs this file, and what a server in `dataDir` would have read about it. POSIX only. */
export function installFakeChrome(dataDir: string): { path: string; cookieFile: string } {
  const path = join(dataDir, "fake-chrome"), cookieFile = join(dataDir, "fake-chrome-cookies.json");
  writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${fileURLToPath(import.meta.url)}' '${cookieFile}'\n`);
  chmodSync(path, 0o755);
  const identity = identityFile(dataDir, path);
  mkdirSync(dirname(identity), { recursive: true });
  writeFileSync(identity, JSON.stringify({ ...FAKE_IDENTITY, fingerprint: chromeFingerprint(path), calibratedAt: new Date(0).toISOString() }));
  return { path, cookieFile };
}

function run(cookieFile: string): void {
  const chrome = new FakeChrome();
  const pipe = pipeTransport(createWriteStream("", { fd: 4 }), createReadStream("", { fd: 3 }));
  const cookies: unknown[] = existsSync(cookieFile) ? JSON.parse(readFileSync(cookieFile, "utf8")) as unknown[] : [];
  chrome.onMessage((message) => pipe.send(message));
  chrome.onClose(() => process.exit(0));
  pipe.onClose(() => process.exit(0));
  pipe.onMessage((message) => {
    const { id, method, params } = JSON.parse(message) as { id: number; method: string; params?: { cookies?: unknown[] } };
    if (method === "Storage.getCookies") return pipe.send(JSON.stringify({ id, result: { cookies } }));
    if (method === "Storage.setCookies") {
      cookies.push(...params?.cookies ?? []);
      writeFileSync(cookieFile, JSON.stringify(cookies));
      return pipe.send(JSON.stringify({ id, result: {} }));
    }
    chrome.send(message);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) run(process.argv[2]!);

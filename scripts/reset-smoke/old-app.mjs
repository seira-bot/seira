// The "old process" of the reset, run by Electron: it makes fake Seira folders, writes the real reset marker with the hash
// of a new token, restarts the app with that token through the copy of Electron that run.mjs made, and quits. The restarted
// process is the real electron/boot.mjs.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { BrowserWindow, app } from "electron";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const { RESET_MARKER_FILE, createResetToken, finishResetArg, resetTargets, writeResetMarker } = await import(pathToFileURL(path.join(repoRoot, "electron", "delete-everything.mjs")).href);
const { LEGACY_APP_NAME, LEGACY_HOME_PREFIX } = await import(pathToFileURL(path.join(repoRoot, "electron", "legacy-names.mjs")).href);

const option = (name) => process.argv.find((entry) => entry.startsWith(`--${name}=`))?.slice(name.length + 3);
const report = option("report");
const finishExec = option("finish-exec");
if (!report || !finishExec) {
  console.error("old-app: --report=<file> and --finish-exec=<binary> are required");
  app.exit(2);
}

const FILE_HOLDER_MS = 3000;
const LEASE_HOLDER_MS = 1500;

app.setName("Seira");
app.setPath("userData", path.join(app.getPath("appData"), "Seira"));
if (process.platform === "linux") app.commandLine.appendSwitch("no-sandbox");

const home = app.getPath("home");
const appData = app.getPath("appData");
const userData = app.getPath("userData");
const dataDir = path.join(home, ".seira");
const folders = [dataDir, path.join(home, LEGACY_HOME_PREFIX), path.join(home, ".seira-companion"), path.join(appData, LEGACY_APP_NAME), userData];
const keepFile = path.join(home, "Documents", "Seira", "keep.txt");

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fail(message) {
  console.error(`old-app: ${message}`);
  app.exit(2);
}

function pageServer() {
  const html = `<!doctype html><meta charset="utf-8"><body><script>
    localStorage.setItem("seira-smoke", "x".repeat(2000));
    document.cookie = "seira_smoke=1; max-age=86400; path=/";
    const open = indexedDB.open("seira-smoke", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("rows");
    open.onsuccess = () => {
      const tx = open.result.transaction("rows", "readwrite");
      tx.objectStore("rows").put("y".repeat(5000), "a");
      tx.oncomplete = () => fetch("/done");
    };
    open.onerror = () => fetch("/done");
  </script>`;
  return new Promise((resolve) => {
    let finished;
    const done = new Promise((ok) => { finished = ok; });
    const server = http.createServer((request, response) => {
      if (request.url === "/done") finished();
      response.setHeader("content-type", "text/html");
      response.end(html);
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, done, url: `http://127.0.0.1:${server.address().port}/` }));
  });
}

async function run() {
  if (folders.some((folder) => fs.existsSync(folder)) || fs.existsSync(path.join(home, "Documents", "Seira"))) {
    fail("a Seira folder already exists here; the smoke runs only on an empty home");
    return;
  }
  write(path.join(dataDir, "config.json"), "{}");
  write(path.join(dataDir, "bots.json"), "[]");
  for (const index of [1, 2, 3]) write(path.join(dataDir, "bots", `bot-${index}`, "notes", "n.json"), `{"n":${index}}`);
  write(path.join(home, LEGACY_HOME_PREFIX, "config.json"), "{}");
  write(path.join(home, ".seira-companion", "x.json"), "{}");
  write(path.join(appData, LEGACY_APP_NAME, "Preferences"), "{}");
  write(keepFile, "keep");

  const options = { stdio: "ignore", detached: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } };
  spawn(process.execPath, [path.join(here, "holder.mjs"), "file", dataDir, repoRoot, String(FILE_HOLDER_MS)], options).unref();
  spawn(process.execPath, [path.join(here, "holder.mjs"), "lease", dataDir, repoRoot, String(LEASE_HOLDER_MS)], options).unref();

  const { server, done, url } = await pageServer();
  await app.whenReady();
  const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  await window.loadURL(url);
  await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 10_000))]);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  server.close();

  const { targets } = resetTargets({ home, appData, userData, appName: "Seira", dataDir, environments: [] });
  const markerFile = path.join(appData, RESET_MARKER_FILE);
  const { token, tokenHash } = createResetToken();
  writeResetMarker(markerFile, { targets, after: "quit", tokenHash });
  fs.writeFileSync(report, JSON.stringify({ home, appData, targets, keepFile, markerFile }));
  const args = [repoRoot, finishResetArg(token)];
  if (process.platform === "linux") args.push("--no-sandbox");
  app.relaunch({ execPath: finishExec, args });
  app.quit();
}

run().catch((error) => fail(error?.stack ?? String(error)));

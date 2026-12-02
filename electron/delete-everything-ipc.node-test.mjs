import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import environments from "./environments.cjs";
import localOrigin from "./local-origin.cjs";
import { installDeleteEverything } from "./delete-everything.mjs";

const origin = "http://127.0.0.1:48993";
const mainSource = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");

function preload({ remote }) {
  let bridge;
  vm.runInNewContext(readFileSync(new URL("./preload.cjs", import.meta.url), "utf8"), {
    process: { platform: "fixture", argv: [`--seira-local-origin=${origin}`, "--seira-company-desktop=1"] },
    location: { origin: remote ? "https://remote.example.test" : origin }, TextEncoder, localStorage: { getItem: () => null },
    require: () => ({ webUtils: {}, contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
      ipcRenderer: { on() {}, removeListener() {}, send() {}, invoke: () => Promise.resolve("cancelled") } }),
  });
  return bridge;
}

/** The real guard of main.mjs, cut out of its source, around the real handler. */
function installed(t, { allowed = () => true, response = 2 } = {}) {
  const start = mainSource.indexOf("const workspaceOnly ="), end = mainSource.indexOf("// No renderer-supplied address", start);
  assert.ok(start >= 0 && end > start);
  const root = mkdtempSync(path.join(tmpdir(), "seira-reset-ipc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  mkdirSync(path.join(home, ".seira"), { recursive: true });
  writeFileSync(path.join(home, ".seira", "bots.json"), "[]");
  const handlers = new Map(), frame = { url: `${origin}/` }, contents = { mainFrame: frame }, shown = [], quits = [], relaunches = [];
  localOrigin.setLocalOrigin(origin);
  const context = vm.createContext({
    localOnly: localOrigin.localOnly, workspaceSenderAllowed: environments.workspaceSenderAllowed, mainWindow: { webContents: contents },
    rendererOrigin: () => origin, environmentsState: { environments: [], activeId: "local" },
  });
  vm.runInContext(`${mainSource.slice(start, end)}\nthis.localWorkspaceOnly = localWorkspaceOnly;`, context);
  installDeleteEverything({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    guard: context.localWorkspaceOnly,
    app: { getPath: (name) => (name === "home" ? home : name === "appData" ? path.join(home, ".config") : path.join(home, ".config", "Seira")), getName: () => "Seira", getAppPath: () => path.join(root, "app") },
    dialog: { showMessageBox: async (options) => { shown.push(options); return { response }; } },
    t: (key) => key, allowed, dataDir: () => path.join(home, ".seira"), environments: () => [],
    signOut: [], openAtLoginOff: () => {}, relaunch: (args) => relaunches.push(args), quit: () => quits.push(1),
  });
  return { handle: handlers.get("desktop:delete-everything"), contents, frame, shown, quits, relaunches, markerFile: path.join(home, ".config", "seira-reset.json") };
}

test("main wires the reset through the guard that allows only the main window's own local page (AC-26)", () => {
  assert.match(mainSource, /installDeleteEverything\(\{ ipcMain, guard: localWorkspaceOnly,/);
});

test("main allows the reset only in a packaged app, without remote access and before shutdown (AC-34)", () => {
  assert.match(mainSource, /installDeleteEverything\(\{ ipcMain, guard: localWorkspaceOnly, app, dialog, t: nativeT, allowed: \(\) => app\.isPackaged && !desktopRemoteAccess && !desktopShutdownStarted,/);
});

test("when the owner check refuses, the local page gets cancelled and no dialog opens (AC-34)", async (t) => {
  const { handle, contents, frame, shown, quits, relaunches } = installed(t, { allowed: () => false });
  assert.equal(await handle({ sender: contents, senderFrame: frame }), "cancelled");
  assert.equal(shown.length, 0);
  assert.equal(quits.length, 0);
  assert.equal(relaunches.length, 0);
});

test("a confirmed reset relaunches with a fresh token, drops a stale one, and the marker keeps only its hash (AC-31)", async (t) => {
  const stale = "--seira-finish-reset=" + "a".repeat(64);
  process.argv.push(stale);
  t.after(() => process.argv.splice(process.argv.indexOf(stale), 1));
  const { handle, contents, frame, shown, quits, relaunches, markerFile } = installed(t, { response: 0 });
  assert.equal(await handle({ sender: contents, senderFrame: frame }), "started");
  assert.equal(shown.length, 1);
  assert.equal(quits.length, 1);
  assert.equal(relaunches.length, 1);
  const args = relaunches[0];
  assert.ok(!args.includes(stale));
  assert.equal(args.filter((arg) => arg.startsWith("--seira-finish-reset")).length, 1);
  const token = /^--seira-finish-reset=([0-9a-f]{64})$/.exec(args.at(-1))?.[1];
  assert.ok(token, args.at(-1));
  const text = readFileSync(markerFile, "utf8");
  assert.equal(JSON.parse(text).tokenHash, createHash("sha256").update(token).digest("hex"));
  assert.ok(!text.includes(token));
});

test("a remote page, a subframe, another window and a frame-less sender are refused and no dialog opens (AC-26)", async (t) => {
  const { handle, contents, frame, shown, quits } = installed(t);
  const refused = [
    { sender: contents, senderFrame: { url: "https://remote.example.test/" } },
    { sender: contents, senderFrame: { url: `${origin}/subframe` } },
    { sender: {}, senderFrame: frame },
    { sender: contents },
    {},
  ];
  for (const sender of refused) await assert.rejects(async () => handle(sender), /only available|only the main/i);
  assert.equal(shown.length, 0);
  assert.equal(quits.length, 0);
});

test("the main window's own local page reaches the handler (AC-26)", async (t) => {
  const { handle, contents, frame, shown } = installed(t);
  assert.equal(await handle({ sender: contents, senderFrame: frame }), "cancelled");
  assert.equal(shown.length, 1);
  assert.equal(shown[0].message, "native.dialog.deleteEverything.title");
});

test("the preload of a remote page does not expose deleteEverything, the local page's does (AC-26)", () => {
  assert.equal(preload({ remote: true }).deleteEverything, undefined);
  assert.equal(typeof preload({ remote: false }).deleteEverything, "function");
});

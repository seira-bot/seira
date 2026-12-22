import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { createLocalServerLaunch } from "./local-server-launch.mjs";
import { DESKTOP_PORTS } from "./desktop-ports.mjs";
import { createRemoteOnlyMain } from "./remote-only-main.mjs";
import { createServerSupervisor } from "./server-supervisor.mjs";
import { createLaunchReadiness } from "./service-readiness.mjs";

const MAIN = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const VPS = { id: "vps", kind: "remote", name: "Office", origin: "https://bots.example.test" };
const LAB = { id: "lab", kind: "local", name: "Lab", dataDir: "/data/lab" };
const LOCAL = "http://127.0.0.1:8799";
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function section(start, end) {
  const from = MAIN.indexOf(start), to = MAIN.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `main.mjs section moved: ${start}`);
  return MAIN.slice(from, to);
}

/** main.mjs's own launch step and server start, over a process maker that records every server process. `taken`: ports
 * another program answers on. */
function launch({ on, environments = [VPS], activeId = "vps", taken = [], dies = false }) {
  const forks = [], lines = [];
  const w = { forks, lines, on, state: { environments, activeId }, trusted: [], resumed: 0, failed: 0, loaded: [], switched: [], windows: [] };
  const window = () => ({ destroyed: false, isDestroyed() { return this.destroyed; }, destroy() { this.destroyed = true; }, setProgressBar() {} });
  w.window = window();
  const context = vm.createContext({
    desktopShutdownStarted: false, desktopRemoteAccess: null, SERVER_PORT: DESKTOP_PORTS[0], DESKTOP_PORTS, serverStartConflictOnly: false,
    app: { isPackaged: true, getPath: () => "/fixture", getAppPath: () => "/fixture" }, process: { env: {}, resourcesPath: "/fixture", mas: false }, slog: (line) => lines.push(line),
    startupTimeline: { mark() {} }, systemProxy: { refresh: async () => {}, latest: () => ({}) }, setTimeout: (run) => setImmediate(run),
    serverChildLaunch: () => ({ entry: "/fixture/server.mjs" }), managedComposioChildEnvironment: (_url, _credentials, env) => env, composioBrokerUrl: () => null,
    secureCredentials: {}, desktopDataDirLease: { utilityServerLeaseEnvironment: () => ({}) }, desktopLaunchId: "launch", serverResources: () => ({}),
    credentialStoreUnavailable: false, workspaceCredentialEnv: () => ({}), setShareConnector() {}, resolveCloudflaredBinary: () => null,
    runningDataDir: "/data/home", utilityServerExits: new WeakMap(), listeningSignal: () => ({ hear() {}, heard: () => false }), SERVER_BOOT_TIMEOUT_MS: 1,
    utilityProcess: { fork: (entry, _args, options) => { const child = Object.assign(new EventEmitter(), { pid: forks.length + 1 }); forks.push({ entry, dataDir: options.env.SEIRA_DATA_DIR, child }); return child; } },
    pollServerIdentity: async ({ port }) => ({ outcome: dies ? "timeout" : taken.includes(port) ? "foreign-owner" : "ready" }), bootFailureMessage: (port) => `port ${port} failed`,
    stopUtilityServer: async (proc) => { proc?.emit("exit", 0); return true; }, crashReports: { serverExit() {} }, trustedApprovalMode: { rejectProcess() {} }, managedDesktopRelay: { rejectProcess() {} },
    bootDataDir: "/data/home", desktopDataDir: () => "/data/home", serverReady: false,
  });
  context.launchReady = createLaunchReadiness({ onChange: (ready) => { context.serverReady = ready; } });
  context.launchReady.use("packaged");
  context.serverSupervisor = createServerSupervisor({ restart: async () => ({ proc: null }), stop: async () => true, onReady: () => context.launchReady.ready(context.SERVER_PORT), onUnavailable: () => context.launchReady.failed(), onExhausted() {} });
  vm.runInContext(`${section("async function startServerOn(", "function checkInManagedComposio()").replace(/const remoteOnly = [^]*$/, "")}
    this.startServerPackaged = startServerPackaged;`, context);
  const origin = () => `http://127.0.0.1:${context.SERVER_PORT}`;
  context.remoteOnly = createRemoteOnlyMain({
    prefs: { remoteOnly: () => w.on, setRemoteOnly: (next) => { w.on = next; } }, state: () => w.state, t: (key) => key, log: (line) => lines.push(line),
    local: { start: () => context.startServerPackaged(), isReady: context.launchReady.isReady, origin, failurePage: () => "data:failed" },
    window: { current: () => w.window, create: () => { w.window = window(); w.windows.push(w.window); }, navigate: (url) => w.remoteOnly.localServer.load(url, async (at) => { w.loaded.push(at); return true; }) },
    places: { changed() {}, switchTo: (id) => { w.switched.push(id); }, choose: (id) => { w.switched.push(`chosen:${id}`); } },
    trustLocalOrigin: (at) => w.trusted.push(at), resumeLaunch: () => { w.resumed++; }, unreachablePage: ({ origin: at }) => `data:unreachable ${at}`,
    dialog: { showMessageBox: async (options) => { w.asked = options; return { response: w.answer ?? 2 }; } }, startFailed: () => { w.failed++; },
  });
  w.remoteOnly = context.remoteOnly;
  const step = section("  } else if (app.isPackaged && !remoteOnly.holdAtLaunch()) {", "  if (desktopShutdownStarted) return;\n  await splashReady;");
  w.boot = () => vm.runInContext(`(async () => { if (false) {\n${step}})()`, context);
  return w;
}

test("a launch in remote-only mode spawns no server process, on this computer or for a workspace of it", async () => {
  for (const environments of [[VPS], [LAB, VPS]]) {
    const w = launch({ on: true, environments });
    await w.boot();
    await settle();
    assert.deepEqual(w.forks, []);
    assert.equal(w.remoteOnly.localServer.held(), true);
    assert.equal(w.remoteOnly.onlyServer(), VPS, "the saved server is what opens");
    assert.deepEqual(w.trusted, [], "no page may use this computer while its server is off");
  }
});

test("with the mode off, or on with no server saved by hand, the launch starts this computer's server as ever", async () => {
  const home = { id: "home", kind: "remote", name: "My Cloud", origin: "https://home.example.test", home: true };
  for (const setup of [{ on: false }, { on: true, environments: [], activeId: "local" }, { on: true, environments: [home], activeId: "home" }]) {
    const w = launch(setup);
    await w.boot();
    assert.equal(w.forks.length, 1, JSON.stringify(setup));
    assert.equal(w.remoteOnly.localServer.held(), false);
    assert.equal(w.remoteOnly.onlyServer(), null);
  }
});

test("turning the mode off starts the server at once, on the same data folder, and only once", async () => {
  const w = launch({ on: true });
  await w.boot();
  w.on = false;
  w.remoteOnly.changed(false);
  w.remoteOnly.changed(false);
  await settle();
  assert.deepEqual(w.forks.map(({ dataDir }) => dataDir), ["/data/home"]);
  assert.equal(w.remoteOnly.localServer.held(), false);
  assert.deepEqual(w.trusted, [LOCAL], "its page is trusted from then on");
  assert.equal(w.resumed, 1, "what the launch left out follows");
  assert.deepEqual(w.windows, [], "the window stays");
  assert.deepEqual(w.switched, [], "and so does the server it shows");
  assert.equal(w.failed, 0);
});

test("turning the mode on leaves a running server alone and moves the window off This computer", async () => {
  const w = launch({ on: false, activeId: "local" });
  await w.boot();
  w.on = true;
  w.remoteOnly.changed(true);
  await settle();
  assert.equal(w.forks.length, 1);
  assert.equal(w.forks[0].child.listenerCount("exit") > 0, true, "it is still owned");
  assert.deepEqual(w.switched, ["vps"]);
});

test("a page of this computer's waits for the held server; a port another program took moves it, with a new window", async () => {
  const w = launch({ on: true, taken: [8799] });
  await w.boot();
  const before = w.window;
  await w.remoteOnly.localServer.load(`${LOCAL}/?desktop-settings=workspaces`, async (at) => { w.loaded.push(at); });
  assert.deepEqual(w.loaded, ["http://127.0.0.1:18799/?desktop-settings=workspaces"], "never the other program's page");
  assert.deepEqual(w.trusted, ["http://127.0.0.1:18799"]);
  assert.equal(before.destroyed, true, "the old window's preload trusts the old address");
  assert.equal(w.windows.length, 1);
});

test("a server that can't start says so, and its address is never loaded or trusted", async () => {
  const w = launch({ on: true, dies: true });
  await w.boot();
  w.remoteOnly.turnOff();
  await w.remoteOnly.localServer.load(`${LOCAL}/`, async (at) => { w.loaded.push(at); });
  assert.equal(w.on, false, "the next launch starts it as ever");
  assert.ok(w.forks.length > 0, "it was tried");
  assert.equal(w.failed, 1);
  assert.deepEqual(w.loaded, ["data:failed"]);
  assert.deepEqual(w.trusted, []);
});

test("a saved server that doesn't load while the mode is on asks: try again, show This computer, or stay", async () => {
  const w = launch({ on: true });
  await w.boot();
  assert.equal(w.remoteOnly.unreachable(VPS, "Refused."), true);
  await settle();
  assert.deepEqual(w.loaded, [`data:unreachable ${VPS.origin}`]);
  assert.deepEqual(w.asked.buttons, ["cloudHome.tryAgain", "native.menu.showLocal", "native.common.cancel"]);
  assert.equal(w.forks.length, 0, "nothing starts by itself");
  w.answer = 0;
  w.remoteOnly.unreachable(VPS, "Refused.");
  await settle();
  assert.equal(w.loaded.at(-1), VPS.origin);
  w.answer = 1;
  w.remoteOnly.unreachable(VPS, "Refused.");
  await settle();
  assert.equal(w.on, false);
  assert.equal(w.forks.length, 1);
  assert.deepEqual(w.switched, ["chosen:local"]);
  assert.equal(w.remoteOnly.unreachable(VPS, "Refused."), false, "mode off: the window falls back to This computer as ever");
});

test("only the newest load wins: a page asked for while the server started doesn't replace a later one", async () => {
  let up;
  const loaded = [], go = async (at) => { loaded.push(at); return true; };
  const local = createLocalServerLaunch({ start: () => new Promise((resolve) => { up = resolve; }), isReady: () => false, origin: () => LOCAL, failurePage: () => "data:failed" });
  local.hold(true);
  const first = local.load(`${LOCAL}/home`, go);
  await local.load(VPS.origin, go);
  up(true);
  assert.equal(await first, false);
  assert.deepEqual(loaded, [VPS.origin]);
  await local.load("http://127.0.0.1:87991/", go);
  assert.equal(loaded.at(-1), "http://127.0.0.1:87991/", "another port is not this computer's address");
});

test("main leaves the local origin untrusted while the server is held, and every way to This computer starts it first", () => {
  assert.match(MAIN, /setLocalOrigin\(localServer\.held\(\) \? null : rendererOrigin\(\)\)/);
  for (const [start, end, before] of [["async function switchLocalEnvironmentTo(", "\nasync function switchEnvironment", "serverSupervisor.pause()"], ["async function switchEnvironment(", "\n/** A place the person chose", "persistEnvironments("],
    ["  openLocalSettings: async () => {", "  relaunch: relaunchAfterDesktopRemoteChange", "if (!serverReady)"], ["async function openCloudEntry()", "function openWorkspaceSettings(", "if (!serverReady)"], ["async function openCloudSettings()", "const lendingActivity", "homeWindow.cloudOrigin()"]]) {
    const body = section(start, end), ensured = body.indexOf("await localServer.ensure()");
    assert.ok(ensured > 0 && ensured < body.indexOf(before), start);
  }
  assert.equal(MAIN.match(/\bstartServerPackaged\(\)/g).length, 3, "the launch, its data folder fallback and the declaration");
});

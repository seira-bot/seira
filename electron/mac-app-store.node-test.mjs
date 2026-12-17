import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import sdk from "../scripts/mas-sdk/package.json" with { type: "json" };
import { resolveAdbBinary } from "./android-device.mjs";
import capabilities from "./capabilities.cjs";
import { DESKTOP_PORTS } from "./desktop-ports.mjs";
import { configureMacAppStore, inStoreContainer, storeOpenCodeVersion, storeSmokeResult } from "./mac-app-store.mjs";
import { resolveCloudflaredBinary } from "./managed-companion-tunnel.mjs";
import { serverResources } from "./server-child-launch.mjs";
import { commandPath, probeShellPath } from "./shell-path.mjs";
import { accountFullName } from "./system-name.mjs";
import { systemProxyEnvironment } from "./system-proxy.mjs";
import { checkTailscale, magicDnsEnabled } from "./tailscale-check.mjs";
import { openBlankTerminal } from "./terminal-launch.mjs";

const userData = path.join("fixture", "Library", "Containers", "test.app", "Data", "Library", "Application Support", "Seira Desktop");
const app = { getVersion: () => "1.0.0", getPath: key => { assert.equal(key, "userData"); return userData; } };
const resourcesPath = path.join("fixture", "Resources");

test("the Mac App Store binary forces local storage and disables external resources before server startup", () => {
  const env = {
    SEIRA_DATA_DIR: "external", SEIRA_LAN: "1", SEIRA_FREE_ENGINE: "1", SEIRA_MAC_APP_STORE: "0",
    SEIRA_WEBHOOK_PORT: "8800", SEIRA_WEBHOOK_SOCKET: "socket", SEIRA_TUNNEL_SOCKET: "tunnel",
    SEIRA_CLOUDFLARED_PATH: "cloudflared", CUA_DRIVER_PATH: "driver", SEIRA_ADB_PATH: "adb",
    APPIMAGE: "image", SEIRA_SERVER_RESOURCES_LINK: "external", SEIRA_COMPOSIO_BROKER: "on",
    SEIRA_MAS_OPENCODE_PATH: "external", SEIRA_DISABLE_MODEL_MANIFEST_FETCH: "0",
  };
  const original = { ...env };
  configureMacAppStore(app, { mas: false, env });
  assert.deepEqual(env, original);
  configureMacAppStore(app, { mas: true, env });
  assert.deepEqual(env, {
    SEIRA_DATA_DIR: path.join(userData, "server-data"), SEIRA_LAN: "0", SEIRA_FREE_ENGINE: "0", SEIRA_MAC_APP_STORE: "1",
    SEIRA_COMPOSIO_BROKER: "off", SEIRA_DISABLE_MODEL_MANIFEST_FETCH: "1",
  });
  const child = serverResources({ app, port: 38799, resourcesPath, mas: true });
  assert.equal(child.SEIRA_USER_DATA, userData);
  assert.equal(child.SEIRA_STATIC_DIR, path.join(resourcesPath, "ui"));
  assert.equal(child.SEIRA_PORT, "38799");
  assert.equal(child.SEIRA_WEBHOOK_PORT, "38800");
  assert.equal(child.SEIRA_FREE_ENGINE, "0");
  assert.equal(child.SEIRA_MAC_APP_STORE, "1");
  assert.equal(child.SEIRA_MAS_OPENCODE_PATH, path.join(resourcesPath, "ai", "opencode.mjs"));
  assert.equal(child.SEIRA_LAN, "0");
  const normal = serverResources({ app, port: 8799, resourcesPath, mas: false });
  for (const key of ["SEIRA_WEBHOOK_PORT", "SEIRA_FREE_ENGINE", "SEIRA_MAC_APP_STORE", "SEIRA_LAN", "SEIRA_MAS_OPENCODE_PATH"]) {
    assert.equal(Object.hasOwn(normal, key), false);
  }
});

test("the SDK version check runs only during a packaged Store launch check", async () => {
  await assert.rejects(storeOpenCodeVersion(app, { mas: true, env: { SEIRA_SMOKE_TEST: "1" } }), /Store launch/);
  await assert.rejects(storeOpenCodeVersion({ isPackaged: true }, { mas: true, env: {} }), /Store launch/);
  await assert.rejects(storeOpenCodeVersion({ isPackaged: true }, { mas: false, env: { SEIRA_SMOKE_TEST: "1" } }), /Store launch/);
});

test("the Store checks the free SDK catalog in an isolated worker and removes its temporary home", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "seira-sdk-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packaged = { isPackaged: true, getPath: () => root };
  const runtime = { mas: true, resourcesPath: root, env: { SEIRA_SMOKE_TEST: "1" } };
  const worker = path.join(root, "ai", "opencode.mjs");
  await mkdir(path.dirname(worker));
  const check = async body => {
    await writeFile(worker, `
      import assert from "node:assert/strict";
      import { statSync } from "node:fs";
      import { parentPort, workerData } from "node:worker_threads";
      assert.deepEqual(workerData, { mode: "check", home: process.env.HOME });
      assert.ok(statSync(workerData.home).isDirectory());
      assert.deepEqual(process.execArgv, []);
      assert.equal(process.env.PATH, "");
      assert.equal(process.env.OPENCODE_DISABLE_MODELS_FETCH, "1");
      ${body}
    `);
    try {
      return await storeOpenCodeVersion(packaged, runtime);
    } finally {
      assert.deepEqual(await readdir(root), ["ai"]);
    }
  };
  const version = sdk.dependencies["@opencode/sdk"];
  const reply = { version, models: [{ id: "opencode/foo-free", name: "foo" }] };
  assert.equal(await check(`parentPort.postMessage(${JSON.stringify(reply)}); setInterval(() => {}, 1000);`), version);
  for (const models of [[], null, [{ id: "opencode/foo", name: "foo" }], [{ id: "opencode/foo-free" }]]) {
    await assert.rejects(check(`parentPort.postMessage(${JSON.stringify({ version, models })});`), /free model/);
  }
  await assert.rejects(check('parentPort.postMessage({ error: "unavailable" });'), /check failed: unavailable/);
  await assert.rejects(check('throw new Error("startup failure");'), /startup failure/);
  await assert.rejects(check("parentPort.close();"), /exited before/);
});

test("the smoke result requires container storage and the server that serves this app", () => {
  const dataDir = path.join(userData, "server-data");
  const params = { userData, dataDir, pid: 32, health: { pid: 32, static: true }, updates: "store" };
  assert.deepEqual(storeSmokeResult(params), { container: true, serverOwned: true, updates: "store" });
  assert.equal(storeSmokeResult({ ...params, pid: 33 }).serverOwned, false);
  assert.equal(storeSmokeResult({ ...params, health: { pid: 32, static: false } }).serverOwned, false);
  assert.equal(storeSmokeResult({ ...params, userData: "fixture" }).container, false);
  assert.equal(storeSmokeResult({ ...params, dataDir: null }).container, false);
  assert.equal(inStoreContainer(path.join(userData, "..", "Seira Desktop 2"), userData), false);
  assert.equal(inStoreContainer(userData, userData), false);
});

test("the store page has no local computer, capture or speech controls", () => {
  const options = { platform: "darwin", macAppStore: true };
  const local = capabilities.desktopCapabilities(options);
  assert.equal(local.host.macAppStore, true);
  assert.equal(local.remote, false);
  assert.equal(local.localComputer.available, false);
  assert.equal(local.screenPreview.available, false);
  assert.equal(local.dictation.available, false);
  assert.equal(capabilities.desktopCapabilities({ ...options, remote: true }).host.macAppStore, undefined);
  assert.equal(capabilities.nativeDesktopActions("darwin", true).appleSpeech, false);
  assert.equal(capabilities.nativeDesktopActions("darwin", false).appleSpeech, true);
});

test("the store edition uses separate ports and refuses external commands", async t => {
  const previous = Object.getOwnPropertyDescriptor(process, "mas");
  Object.defineProperty(process, "mas", { value: true, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(process, "mas", previous);
    else delete process.mas;
  });
  const store = await import("./desktop-ports.mjs?mas");
  assert.deepEqual(store.DESKTOP_PORTS, [38799, 48799, 58799]);
  assert.equal(store.DESKTOP_PORTS.some(port => DESKTOP_PORTS.includes(port)), false);
  assert.equal(resolveAdbBinary({ env: { SEIRA_ADB_PATH: "adb" }, exists: assert.fail }), null);
  assert.equal(resolveCloudflaredBinary({ isPackaged: true, resourcesPath, exists: assert.fail }), null);
  assert.equal(await openBlankTerminal("darwin", assert.fail), false);
  assert.equal(await probeShellPath(), null);
  await assert.rejects(commandPath({ probe: assert.fail }), /cannot run/);
  assert.equal(await accountFullName({ platform: "darwin", exec: assert.fail, user: {} }), null);
  assert.deepEqual(await systemProxyEnvironment({ platform: "darwin", env: {}, read: assert.fail }), {});
  assert.deepEqual(await checkTailscale({ install: assert.fail, run: assert.fail }), { state: "not-installed" });
  assert.equal(await magicDnsEnabled({ run: assert.fail }), null);
});

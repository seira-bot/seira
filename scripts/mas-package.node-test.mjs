import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import masConfig from "../electron-builder.mas.cjs";
import sdk from "./mas-sdk/package.json" with { type: "json" };
import afterPack, { checkArchive, checkResources, embedMasProfile } from "./after-pack-mas.mjs";
import { checkAppInfo, checkAppSignature, checkBundleAccess, checkHelperSignature } from "./verify-mas.mjs";
import { checkStoreLaunch } from "./smoke-mas.mjs";

const env = { MAS_APP_VERSION: "1.0.0", MAS_BUILD_NUMBER: "1.2", MAS_PROVISIONING_PROFILE: join(tmpdir(), "test.provisionprofile") };
const config = masConfig({ env });

test("a Store launch needs its own container, loopback server and Store updates", () => {
  const version = sdk.dependencies["@opencode/sdk"];
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const result = {
    capabilities: { host: { macAppStore: true }, remote: false, localComputer: { available: false } },
    health: { static: true, pid: 42 },
    macAppStore: { container: true, updates: "store", serverOwned: true, openCodeVersion: version },
    location: "http://127.0.0.1:38799/",
  };
  checkStoreLaunch(result);
  for (const change of [
    { capabilities: { ...result.capabilities, remote: true } },
    { capabilities: { ...result.capabilities, localComputer: { available: true } } },
    { health: { static: true, pid: 0 } },
    { macAppStore: { ...result.macAppStore, container: false } },
    { macAppStore: { ...result.macAppStore, updates: "direct" } },
    { macAppStore: { ...result.macAppStore, serverOwned: false } },
    { macAppStore: { ...result.macAppStore, openCodeVersion: "0.0.0" } },
    { macAppStore: { ...result.macAppStore, openCodeVersion: `opencode v${version}` } },
    { macAppStore: { ...result.macAppStore, openCodeVersion: `${version}-beta` } },
    { macAppStore: { ...result.macAppStore, openCodeVersion: undefined } },
    { location: "http://127.0.0.1:3000/" },
  ]) assert.throws(() => checkStoreLaunch({ ...result, ...change }));
});

test("the Store build uses a separate identity and excludes the direct download channel", () => {
  assert.equal(config.appId, "bot.seira.desktop");
  assert.equal(config.productName, "Seira Desktop");
  assert.equal(config.extraMetadata.version, env.MAS_APP_VERSION);
  assert.equal(config.buildVersion, env.MAS_BUILD_NUMBER);
  assert.equal(config.mas.provisioningProfile, env.MAS_PROVISIONING_PROFILE);
  assert.equal(config.forceCodeSigning, true);
  assert.deepEqual(config.mac.target, [{ target: "mas", arch: ["universal"] }]);
  assert.equal(config.publish, null);
  assert.equal(config.electronFuses.runAsNode, false);
  assert.equal(config.electronFuses.enableNodeOptionsEnvironmentVariable, false);
  assert.equal(config.extraFiles, undefined);
  assert.deepEqual(config.extraResources.find(r => r.to === "ai/opencode.mjs"),
    { from: "dist-native/mas-opencode/opencode.mjs", to: "ai/opencode.mjs" });
  assert.ok(config.extraResources.some(r => r.from === "third_party/opencode/LICENSE" && r.to === "licenses/opencode-LICENSE.txt"));
  assert.deepEqual(config.extraResources.filter(r => !r.to.startsWith("licenses/")).map(r => r.to),
    ["ai/opencode.mjs", "ui", "server", "companion", "skills"]);
  assert.ok(config.files.includes("electron/vendor/ssh2.cjs"));
  assert.ok(!config.files.some(pattern => pattern.includes("electron-updater")));
});

test("only the embedded copy of a private profile becomes readable to all users", { skip: process.platform === "win32" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "mas-profile-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "store.provisionprofile");
  const contents = join(dir, "Contents");
  const destination = join(contents, "embedded.provisionprofile");
  await mkdir(contents);
  await writeFile(source, "fixture", { mode: 0o600 });
  await embedMasProfile(contents, source);
  assert.deepEqual(await readFile(destination), await readFile(source));
  assert.equal((await stat(destination)).mode & 0o777, 0o644);
  await assert.rejects(embedMasProfile(contents, source), { code: "EEXIST" });
  await rm(destination);
  await symlink(source, destination);
  await assert.rejects(embedMasProfile(contents, source), { code: "EEXIST" });
  assert.equal((await stat(source)).mode & 0o777, 0o600);
});

test("the Store check reports unreadable files and inaccessible directories without following links", { skip: process.platform === "win32" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "mas-access-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = join(dir, "Fixture.app");
  const contents = join(app, "Contents");
  const profile = join(contents, "embedded.provisionprofile");
  await mkdir(contents, { recursive: true });
  await chmod(app, 0o755);
  await chmod(contents, 0o755);
  await writeFile(profile, "fixture", { mode: 0o600 });
  await assert.rejects(checkBundleAccess(app), /Contents\/embedded\.provisionprofile/);
  await chmod(profile, 0o604);
  await assert.rejects(checkBundleAccess(app), /embedded\.provisionprofile/);
  await chmod(profile, 0o644);
  await symlink(dir, join(contents, "link"));
  await checkBundleAccess(app);
  await chmod(contents, 0o754);
  await assert.rejects(checkBundleAccess(app), /Contents/);
});

test("missing or malformed Store inputs stop packaging", async () => {
  for (const name of Object.keys(env)) assert.throws(() => masConfig({ env: { ...env, [name]: "" } }), new RegExp(name));
  assert.throws(() => masConfig({ env: { ...env, MAS_BUILD_NUMBER: "0" } }), /MAS_BUILD_NUMBER/);
  assert.throws(() => masConfig({ env: { ...env, MAS_APP_VERSION: "1.2.3-beta" } }), /MAS_APP_VERSION/);
  await assert.rejects(afterPack({ electronPlatformName: "darwin" }), /Mac App Store build/);
});

test("the Store bundle explains local network access and declares the phone discovery service", () => {
  assert.match(config.mac.extendInfo.NSLocalNetworkUsageDescription, /phone.*Same Wi-Fi/);
  assert.deepEqual(config.mac.extendInfo.NSBonjourServices, ["_seira._tcp"]);
  const info = {
    ...config.mac.extendInfo,
    CFBundleIdentifier: config.appId,
    CFBundleShortVersionString: env.MAS_APP_VERSION,
    CFBundleVersion: env.MAS_BUILD_NUMBER,
  };
  checkAppInfo(info, config);
  for (const description of ["Paired devices", "", null, undefined]) {
    assert.throws(() => checkAppInfo({ ...info, NSLocalNetworkUsageDescription: description }, config), /local network/);
  }
  for (const services of [[], ["_seira._tcp", "_other._tcp"], undefined]) {
    assert.throws(() => checkAppInfo({ ...info, NSBonjourServices: services }, config), /Bonjour/);
  }
});

test("the signing entitlements restrict helpers to the inherited sandbox", async () => {
  async function keys(file) {
    const xml = await readFile(new URL("../" + file, import.meta.url), "utf8");
    return [...xml.matchAll(/<key>([^<]+)<\/key>\s*<true\/>/g)].map(match => match[1]);
  }
  assert.deepEqual(await keys(config.mas.entitlementsInherit), ["com.apple.security.app-sandbox", "com.apple.security.inherit"]);
  assert.deepEqual(await keys(config.mas.entitlementsLoginHelper), ["com.apple.security.app-sandbox"]);
  const parent = await keys(config.mas.entitlements);
  assert.ok(!parent.includes("com.apple.security.device.microphone"));
  assert.ok(!parent.includes("com.apple.security.device.audio-input"));
  assert.equal(config.mac.extendInfo.NSMicrophoneUsageDescription, undefined);
  assert.ok(parent.includes("com.apple.security.app-sandbox"));
  assert.ok(!parent.includes("com.apple.security.inherit"));
  assert.ok(parent.includes("com.apple.security.network.server"));
  assert.ok(parent.includes("com.apple.security.network.client"));
});

test("the archive excludes the updater and requires the Store bootstrap", () => {
  const files = ["/electron/boot.mjs", "/electron/main.mjs", "/electron/preload.cjs", "/src/locales/en.json"];
  assert.throws(() => checkArchive(files), /mac-app-store/);
  files.push("/electron/mac-app-store.mjs");
  checkArchive(files);
  assert.throws(() => checkArchive([...files, "/electron/vendor/opencode"]), /opencode/);
  assert.throws(() => checkArchive([...files, "/electron/vendor/worker.node"]), /worker.node/);
  assert.throws(() => checkArchive([...files, "/electron/vendor/electron-updater.cjs"]), /electron-updater/);
});

test("reject missing notices, external binaries, source maps, update feeds and links from the packaged resources", async t => {
  const contents = await mkdtemp(join(tmpdir(), "seira-mas-"));
  t.after(() => rm(contents, { recursive: true, force: true }));
  const root = join(contents, "Resources");
  const put = async (name, data = "content") => {
    const file = join(root, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, data);
  };
  for (const name of [
    "app.asar", "ui/index.html", "ui/rail.html", "server/index.js", "server/desktop-entry.mjs",
    "server/model-catalog/models-dev.snapshot.json", "companion/index.js",
  ]) await put(name);
  for (const tree of ["server", "companion"]) await put(tree + "/package.json", '{"type":"module"}');
  const check = () => checkResources(root, config.extraResources);
  const worker = "ai/opencode.mjs";
  const source = 'import { parentPort } from "node:worker_threads"; parentPort.close();';
  await put(worker, source);
  await assert.rejects(check(), /licenses/);
  for (const { to } of config.extraResources) if (to.startsWith("licenses/")) await put(to);
  await check();
  for (const name of ["server/code.map", "app-update.yml", "cloudflared", "ui/hidden", "opencode", "server/other.node", "ai/extra.mjs"]) {
    await put(name, name === "ui/hidden" || name === "opencode" ? Buffer.from("cffaedfe", "hex") : "text");
    await assert.rejects(check(), /Unexpected Mac App Store resource/);
    await rm(join(root, name));
  }
  const helpers = join(contents, "Helpers");
  await mkdir(helpers);
  await assert.rejects(check(), /Contents\/Helpers/);
  await rm(helpers, { recursive: true });
  const file = join(root, worker);
  for (const data of ["", "not a worker", Buffer.from("cafebabe", "hex"), source + "\0", Buffer.concat([Buffer.from(source), Buffer.of(255)])]) {
    await put(worker, data);
    await assert.rejects(check(), /OpenCode worker/);
  }
  await put(worker, source);
  if (process.platform !== "win32") {
    await chmod(file, 0o755);
    await assert.rejects(check(), /non-executable/);
    await chmod(file, 0o644);
    await symlink("Resources/ai", helpers);
    await assert.rejects(check(), /Contents\/Helpers/);
    await rm(helpers);
    await rm(file);
    await symlink("../app.asar", file);
    await assert.rejects(check(), /regular/);
    await rm(file);
    await put(worker, source);
  }
  await check();
  await symlink("app.asar", join(root, "linked"));
  await assert.rejects(check(), /linked/);
});

test("reject a wrong profile, a development signature and extra helper permissions", () => {
  const team = "ABCD123456";
  const identifier = team + "." + config.appId;
  const profile = { "com.apple.developer.team-identifier": team, "com.apple.application-identifier": identifier };
  const rights = {
    ...profile,
    "com.apple.security.application-groups": [identifier],
    "com.apple.security.app-sandbox": true,
    "com.apple.security.network.client": true,
    "com.apple.security.network.server": true,
    "com.apple.security.cs.allow-jit": true,
  };
  const signed = { rights, details: "Authority=Apple Distribution: Example" };
  assert.equal(checkAppSignature(signed, profile, "mas", config.appId), team);
  assert.throws(() => checkAppSignature(signed, profile, "mas", "bot.seira.app"), /Wrong profile/);
  const dev = { rights, details: "Authority=Apple Development: Example" };
  assert.throws(() => checkAppSignature(dev, profile, "mas", config.appId));
  assert.equal(checkAppSignature(dev, profile, "mas-dev", config.appId), team);
  const helper = { rights: { "com.apple.security.app-sandbox": true, "com.apple.security.inherit": true }, details: "TeamIdentifier=" + team };
  checkHelperSignature(helper, team);
  assert.throws(() => checkHelperSignature(helper, "OTHER00001"));
  assert.throws(() => checkHelperSignature({ ...helper, rights: { ...helper.rights, "com.apple.security.cs.allow-jit": true } }, team));
  assert.throws(() => checkHelperSignature({ ...helper, rights }, team));
});

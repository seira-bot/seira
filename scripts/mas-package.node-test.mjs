import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import masConfig from "../electron-builder.mas.cjs";
import afterPack, { checkArchive, checkResources } from "./after-pack-mas.mjs";
import { checkAppSignature, checkHelperSignature } from "./verify-mas.mjs";
import { checkStoreLaunch } from "./smoke-mas.mjs";

const env = { MAS_APP_VERSION: "1.0.0", MAS_BUILD_NUMBER: "1.2", MAS_PROVISIONING_PROFILE: join(tmpdir(), "test.provisionprofile") };
const config = masConfig({ env });

test("a Store launch needs its own container, loopback server and Store updates", () => {
  const result = {
    capabilities: { host: { macAppStore: true }, remote: false, localComputer: { available: false } },
    health: { static: true, pid: 42 },
    macAppStore: { container: true, updates: "store", serverOwned: true },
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
  assert.deepEqual(config.extraResources.filter(r => !r.to.startsWith("licenses/")).map(r => r.to), ["ui", "server", "companion", "skills"]);
  assert.ok(config.files.includes("electron/vendor/ssh2.cjs"));
  assert.ok(!config.files.some(pattern => pattern.includes("electron-updater")));
});

test("missing or malformed Store inputs stop packaging", async () => {
  for (const name of Object.keys(env)) assert.throws(() => masConfig({ env: { ...env, [name]: "" } }), new RegExp(name));
  assert.throws(() => masConfig({ env: { ...env, MAS_BUILD_NUMBER: "0" } }), /MAS_BUILD_NUMBER/);
  assert.throws(() => masConfig({ env: { ...env, MAS_APP_VERSION: "1.2.3-beta" } }), /MAS_APP_VERSION/);
  await assert.rejects(afterPack({ electronPlatformName: "darwin" }), /Mac App Store build/);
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
  assert.throws(() => checkArchive([...files, "/electron/vendor/electron-updater.cjs"]), /electron-updater/);
});

test("reject missing notices, external binaries, source maps, update feeds and links from the packaged resources", async t => {
  const root = await mkdtemp(join(tmpdir(), "seira-mas-"));
  t.after(() => rm(root, { recursive: true, force: true }));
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
  await assert.rejects(check(), /licenses/);
  for (const { to } of config.extraResources) if (to.startsWith("licenses/")) await put(to);
  await check();
  for (const name of ["server/code.map", "app-update.yml", "cloudflared", "ui/hidden"]) {
    await put(name, name === "ui/hidden" ? Buffer.from("cffaedfe", "hex") : "text");
    await assert.rejects(check(), /Unexpected Mac App Store resource/);
    await rm(join(root, name));
  }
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
  assert.throws(() => checkHelperSignature({ ...helper, rights }, team));
});

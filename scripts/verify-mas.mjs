import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import masConfig from "../electron-builder.mas.cjs";
import { verifyMasResources } from "./after-pack-mas.mjs";
import { machOArchs } from "./mac-thin.mjs";
import { openCodeHelper } from "./mas-opencode.mjs";

function run(tool, args, input) {
  const result = spawnSync(tool, args, { input });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${tool} failed: ${result.stderr}`);
  return result;
}

function plist(data, key) {
  const scalar = key && key !== "Entitlements";
  const flags = key ? ["-extract", key, scalar ? "raw" : "json"] : ["-convert", "json"];
  const output = run("plutil", [...flags, "-o", "-", "-"], data).stdout.toString();
  return scalar ? output.trim() : JSON.parse(output);
}

function signature(file, arch) {
  const result = run("codesign", ["--display", "--verbose=4", "--architecture", arch, "--entitlements", "-", "--xml", file]);
  return { rights: plist(result.stdout), details: result.stderr.toString() };
}

export function checkAppInfo(info, config) {
  assert.equal(info.CFBundleIdentifier, config.appId);
  assert.equal(info.CFBundleShortVersionString, config.extraMetadata.version);
  assert.equal(info.CFBundleVersion, config.buildVersion);
  assert.ok(!Object.hasOwn(info, "NSLocalNetworkUsageDescription"), "Unexpected local network usage description");
}

export function checkAppSignature({ rights, details }, profile, target, appId) {
  const team = profile["com.apple.developer.team-identifier"];
  assert.match(team, /^[A-Z0-9]{10}$/);
  const identifier = `${team}.${appId}`;
  assert.equal(profile["com.apple.application-identifier"], identifier, "Wrong profile for this bundle");
  assert.equal(rights["com.apple.application-identifier"], identifier);
  assert.equal(rights["com.apple.developer.team-identifier"], team);
  assert.deepEqual(rights["com.apple.security.application-groups"], [identifier]);
  for (const key of ["app-sandbox", "network.client", "network.server", "cs.allow-jit"]) {
    assert.equal(rights[`com.apple.security.${key}`], true, `Missing ${key}`);
  }
  for (const key of ["inherit", "cs.disable-library-validation", "cs.allow-unsigned-executable-memory", "cs.allow-dyld-environment-variables"]) {
    assert.ok(!rights[`com.apple.security.${key}`], `Unexpected ${key}`);
  }
  if (target === "mas") {
    assert.match(details, /^Authority=(Apple Distribution|3rd Party Mac Developer Application):/m);
    assert.ok(!rights["com.apple.security.get-task-allow"] && !profile["com.apple.security.get-task-allow"]);
  } else {
    assert.match(details, /^Authority=(Apple Development|Mac Developer):/m);
  }
  return team;
}

export function checkHelperSignature({ rights, details }, team) {
  assert.ok(details.split("\n").includes(`TeamIdentifier=${team}`), "Unexpected helper signing team");
  assert.deepEqual(rights, {
    "com.apple.security.app-sandbox": true,
    "com.apple.security.inherit": true,
  });
}

async function verify(target) {
  assert.ok(target === "mas" || target === "mas-dev", "Usage: node scripts/verify-mas.mjs mas|mas-dev");
  const config = masConfig();
  const out = join(config.directories.output, `${target}-universal`);
  const app = join(out, config.productName + ".app");
  const contents = join(app, "Contents");
  const info = plist(await readFile(join(contents, "Info.plist")));
  checkAppInfo(info, config);
  const embedded = join(contents, "embedded.provisionprofile");
  assert.ok((await readFile(embedded)).equals(await readFile(config.mas.provisioningProfile)), "Unexpected provisioning profile");
  const profile = plist(run("security", ["cms", "-D", "-i", embedded]).stdout, "Entitlements");
  run("codesign", ["--verify", "--deep", "--strict", "--all-architectures", app]);
  const openCode = await openCodeHelper(contents);
  assert.deepEqual((await machOArchs(openCode)).sort(), ["arm64", "x86_64"]);
  run("codesign", ["--verify", "--strict", "--all-architectures", openCode]);
  const frameworks = join(contents, "Frameworks");
  const helpers = (await readdir(frameworks)).filter(file => file.endsWith(".app"));
  assert.ok(helpers.includes(`${config.productName} Helper.app`), "Missing Electron utility helper");
  for (const arch of ["x86_64", "arm64"]) {
    const appSignature = signature(app, arch);
    const team = checkAppSignature(appSignature, profile, target, config.appId);
    const cli = signature(openCode, arch);
    checkHelperSignature(cli, team);
    assert.equal(cli.details.match(/^Authority=.+/m)?.[0], appSignature.details.match(/^Authority=.+/m)?.[0],
      "OpenCode must use the application signing certificate");
    assert.equal(info.ElectronTeamID, team);
    for (const file of helpers) checkHelperSignature(signature(join(frameworks, file), arch), team);
  }
  await verifyMasResources(join(contents, "Resources"), config.extraResources);
  if (target === "mas") {
    const pkg = `Seira-Desktop-${config.extraMetadata.version}-universal.pkg`;
    assert.deepEqual((await readdir(out)).filter(file => file.endsWith(".pkg")), [pkg]);
    const installer = run("pkgutil", ["--check-signature", join(out, pkg)]).stdout.toString();
    const team = profile["com.apple.developer.team-identifier"];
    assert.ok(installer.split("\n").some(line => line.includes("3rd Party Mac Developer Installer:") && line.includes(`(${team})`)),
      "Expected a Mac Installer Distribution certificate from the application team");
  }
  console.log(`Verified ${target} ${config.productName} ${config.extraMetadata.version} (${config.buildVersion}).`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await verify(process.argv[2]);

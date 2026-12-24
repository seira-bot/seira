// Publishes the builds of `seira-wa` as one GitHub release, and writes the manifest that Seira ships (docs/releasing.md).
// The release is never marked Latest: the installers and the app updaters read releases/latest, which must stay the app.
// It stays a draft until GitHub reports the size and the SHA-256 of every build, so a part of the targets is never public.
// Exit status: 0 done, 1 a check failed, 2 wrong use or an API error.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { findRelease } from "./release-assets.mjs";
import { resolveTag } from "./publish-browser-engine-release.mjs";

/** The targets of the manifest, and the Rust target of each. */
export const TARGETS = Object.freeze({
  "linux-x64": { triple: "x86_64-unknown-linux-gnu" },
  "linux-arm64": { triple: "aarch64-unknown-linux-gnu" },
  "linux-x64-musl": { triple: "x86_64-unknown-linux-musl" },
  "linux-arm64-musl": { triple: "aarch64-unknown-linux-musl" },
  "darwin-x64": { triple: "x86_64-apple-darwin" },
  "darwin-arm64": { triple: "aarch64-apple-darwin" },
  "win32-x64": { triple: "x86_64-pc-windows-msvc" },
  "win32-arm64": { triple: "aarch64-pc-windows-msvc" },
});

export const REPO = "seira-bot/seira";
export const MANIFEST = "release-manifest.json";
export const LICENSES = "THIRD_PARTY_LICENSES.txt";
const VERSION = /^\d+\.\d+\.\d+$/;
const SHA = /^[0-9a-f]{40}$/;
/** `previous` keeps this many versions per target, the limit of the manifest format. */
const PREVIOUS = 20;
const MANIFEST_PATH = fileURLToPath(new URL("../server/whatsapp/release-manifest.json", import.meta.url));

export const USAGE = `Usage: node scripts/whatsapp-helper-release.mjs version
       node scripts/whatsapp-helper-release.mjs publish <folder> --commit <40-hex commit>
       node scripts/whatsapp-helper-release.mjs pin <version>`;

export class CheckError extends Error {}

export const fileFor = (target) => `seira-wa-${target}${target.startsWith("win32-") ? ".exe" : ""}`;
/** The list of the parts in the build of a target. */
export const sbomFor = (target) => `seira-wa-${target}.cdx.json`;
export const tagFor = (version) => `seira-wa-v${version}`;
export const urlFor = (version, target) => `https://github.com/${REPO}/releases/download/${tagFor(version)}/${fileFor(target)}`;

/** The version of the crate, which names the release. */
export function crateVersion(cargoToml = readFileSync(new URL("../seira-wa/Cargo.toml", import.meta.url), "utf8")) {
  const version = /^\[package\]\r?\n(?:(?!\[).*\r?\n)*?version = "([^"]+)"/m.exec(cargoToml)?.[1];
  if (!VERSION.test(version ?? "")) throw new CheckError("seira-wa/Cargo.toml has no plain version");
  return version;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The manifest entry of each target, from the files in `folder`. Every target must be there with its SBOM, and nothing else but the licences. */
export function buildsIn(folder, version) {
  const wanted = [...Object.keys(TARGETS).flatMap((target) => [fileFor(target), sbomFor(target)]), LICENSES].sort();
  const found = readdirSync(folder).sort();
  if (JSON.stringify(found) !== JSON.stringify(wanted)) throw new CheckError(`the folder must hold exactly ${wanted.join(", ")}; it holds ${found.join(", ") || "nothing"}`);
  return Object.fromEntries(Object.keys(TARGETS).map((target) => {
    const bytes = readFileSync(join(folder, fileFor(target)));
    if (!bytes.length) throw new CheckError(`${fileFor(target)} is empty`);
    return [target, { url: urlFor(version, target), sha256: sha256(bytes), bytes: bytes.length }];
  }));
}

/** The SBOM of each target, by file name. Each one must be about this version and target. */
export function sbomsIn(folder, version) {
  return Object.fromEntries(Object.keys(TARGETS).map((target) => {
    const name = sbomFor(target);
    const bytes = readFileSync(join(folder, name));
    let bom;
    try {
      bom = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw new CheckError(`${name} is not JSON`);
    }
    const program = bom?.metadata?.component;
    const about = program?.properties?.find((property) => property.name === "seira:target")?.value;
    if (bom?.bomFormat !== "CycloneDX" || !bom.components?.length || program?.version !== version || about !== target) throw new CheckError(`${name} is not the SBOM of ${target} ${version}`);
    return [name, { bytes: bytes.length, sha256: sha256(bytes) }];
  }));
}

/** The manifest that pins `builds`. The builds that `current` pins move to `previous`, so an installed copy can run until its update. */
export function nextManifest(current, version, builds) {
  if (current.version === version) throw new CheckError(`version ${version} is already pinned`);
  const previous = {};
  for (const target of Object.keys(TARGETS)) {
    const old = current.builds[target];
    const list = [...(old ? [{ version: current.version, sha256: old.sha256 }] : []), ...(current.previous[target] ?? [])]
      .filter((entry) => entry.version !== version).slice(0, PREVIOUS);
    if (list.length) previous[target] = list;
  }
  return { format: 1, version, builds, previous };
}

const listAssets = (api, repo, id) => api(`repos/${repo}/releases/${id}/assets?per_page=100`);

/** Why the assets of a release are not exactly `expected` (name to size and SHA-256), or null. GitHub computes `digest` from the bytes it stores. */
export function assetProblem(assets, expected) {
  const names = assets.map((asset) => asset.name).sort();
  const wanted = Object.keys(expected).sort();
  if (JSON.stringify(names) !== JSON.stringify(wanted)) return `the release holds ${names.join(", ") || "nothing"}, not ${wanted.join(", ")}`;
  for (const asset of assets) {
    const { bytes, sha256: hash } = expected[asset.name];
    if (asset.state !== "uploaded" || asset.size !== bytes || asset.digest !== `sha256:${hash}`) return `${asset.name} on the release is not the file that was built`;
  }
  return null;
}

/** Publishes the files of `folder` as the release of `version`, built from `commit`. It can run again while the release is a draft. */
export async function publish({ api, run, tagApi, folder, version, commit, repo = REPO, log = console.log, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  if (!SHA.test(commit ?? "")) throw new CheckError("--commit must be the 40-character commit of the build");
  const tag = tagFor(version);
  const builds = buildsIn(folder, version);
  const manifest = `${JSON.stringify({ format: 1, version, builds, previous: {} }, null, 2)}\n`;
  const manifestFile = join(folder, MANIFEST);
  const licenses = readFileSync(join(folder, LICENSES));
  const expected = {
    ...Object.fromEntries(Object.entries(builds).map(([target, { bytes, sha256: hash }]) => [fileFor(target), { bytes, sha256: hash }])),
    ...sbomsIn(folder, version),
    [LICENSES]: { bytes: licenses.length, sha256: sha256(licenses) },
    [MANIFEST]: { bytes: Buffer.byteLength(manifest), sha256: sha256(manifest) },
  };

  let release = await findRelease(api, repo, tag);
  if (release && !release.draft) throw new CheckError(`${tag} is already published. Raise the version in seira-wa/Cargo.toml.`);
  const existing = resolveTag(repo, tag, tagApi);
  if (existing.error) throw new CheckError(existing.error);
  if (existing.commit !== undefined && existing.commit !== commit) throw new CheckError(`${tag} already points at ${existing.commit}, not at ${commit}. A tag is never moved.`);

  const notes = `The WhatsApp program of Seira, built from ${commit}. Not an app release: Seira downloads the build for your computer when you install WhatsApp in Apps.`;
  const common = [tag, "--repo", repo, "--target", commit, "--title", tag, "--notes", notes, "--latest=false"];
  await run(release ? ["release", "edit", ...common] : ["release", "create", ...common, "--draft"]);
  writeFileSync(manifestFile, manifest);
  await run(["release", "upload", tag, "--repo", repo, "--clobber", ...Object.keys(expected).map((name) => join(folder, name))]);

  // The release list can show a new or changed draft some seconds late.
  for (let attempt = 0; attempt < 12; attempt++) {
    if (attempt) await sleep(5_000);
    release = await findRelease(api, repo, tag);
    if (release?.target_commitish === commit) break;
  }
  if (!release?.draft || release.target_commitish !== commit) throw new CheckError(`the draft of ${tag} is not on ${commit}`);
  const problem = assetProblem(await listAssets(api, repo, release.id), expected);
  if (problem) throw new CheckError(`${problem}. ${tag} stays a draft.`);
  await run(["release", "edit", tag, "--repo", repo, "--draft=false", "--latest=false"]);
  const tagged = resolveTag(repo, tag, tagApi);
  if (tagged.commit !== commit) throw new CheckError(tagged.error ?? `${tag} points at ${tagged.commit ?? "nothing"}, not at ${commit}`);
  log(`Published ${tag}. Next: node scripts/whatsapp-helper-release.mjs pin ${version}`);
}

/** The manifest for `version`, after every build was downloaded from its public address and hashed again. */
export async function pin({ version, current, fetchImpl = fetch, log = console.log }) {
  if (!VERSION.test(version ?? "")) throw new CheckError("the version must look like 1.2.3");
  const download = async (url) => {
    const response = await fetchImpl(url);
    if (!response.ok) throw new CheckError(`${url} answered ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
  const published = JSON.parse((await download(`https://github.com/${REPO}/releases/download/${tagFor(version)}/${MANIFEST}`)).toString("utf8"));
  const builds = {};
  for (const target of Object.keys(TARGETS)) {
    const bytes = await download(urlFor(version, target));
    const entry = { url: urlFor(version, target), sha256: sha256(bytes), bytes: bytes.length };
    const said = published.builds?.[target];
    if (said?.sha256 !== entry.sha256 || said?.bytes !== entry.bytes) throw new CheckError(`${fileFor(target)} is not the build that the release lists`);
    log(`${entry.sha256}  ${fileFor(target)}`);
    builds[target] = entry;
  }
  return nextManifest(current, version, builds);
}

const gh = (args, options = {}) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024, ...options });

function tagApi(args) {
  try {
    return { ok: true, body: gh(["api", ...args], { stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (error) {
    const text = String(error.stderr ?? error.message);
    return { ok: false, status: Number(/HTTP (\d{3})/.exec(text)?.[1]) || null, error: text.trim().slice(0, 300) };
  }
}

async function main([command, argument, ...rest]) {
  if (command === "version" && argument === undefined) return console.log(crateVersion());
  if (command === "publish" && argument && rest.length === 2 && rest[0] === "--commit") {
    const api = async (path) => JSON.parse(gh(["api", path]));
    return publish({ api, run: async (args) => { gh(args, { stdio: "inherit" }); }, tagApi, folder: resolve(argument), version: crateVersion(), commit: rest[1] });
  }
  if (command === "pin" && argument && !rest.length) {
    const manifest = await pin({ version: argument, current: JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) });
    writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
    return console.log("Wrote server/whatsapp/release-manifest.json. Open a pull request with it.");
  }
  console.error(USAGE);
  process.exitCode = 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`whatsapp-helper-release: ${error.message}`);
    process.exitCode = error instanceof CheckError ? 1 : 2;
  });
}

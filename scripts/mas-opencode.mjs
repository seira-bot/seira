import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { OPENCODE_STANDALONE as release } from "../server/drivers/acp/opencode-release.ts";
import { extractZipMember, readZipDirectory } from "../server/zip-archive.ts";
import { isMachO, LIPO_ARCH, machOArchs, writeThinMachO } from "./mac-thin.mjs";

const run = promisify(execFile);
const architectures = ["arm64", "x64"];

export async function checkDigest(file, expected) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  assert.equal(hash.digest("hex"), expected, "OpenCode SHA-256 mismatch");
}

export async function downloadArchive(asset, path, request = fetch) {
  const signal = AbortSignal.timeout(300_000);
  let url = new URL(asset.url);
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.ok(url.protocol === "https:" && !url.username && !url.password && !url.port && release.hosts.includes(url.hostname),
      "Unexpected OpenCode download host");
    const response = await request(url, { redirect: "manual", signal });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      url = new URL(location, url);
      continue;
    }
    assert.equal(response.status, 200, "OpenCode download failed");
    let bytes = 0;
    await pipeline(response.body, async function* limit(chunks) {
      for await (const chunk of chunks) {
        bytes += chunk.length;
        assert.ok(bytes <= asset.approxBytes, "Oversized OpenCode archive");
        yield chunk;
      }
    }, createWriteStream(path, { flags: "wx" }));
    assert.equal(bytes, asset.approxBytes, "Incomplete OpenCode archive");
    await checkDigest(path, asset.sha256);
    return;
  }
  throw new Error("Too many OpenCode download redirects");
}

async function prepare(arch) {
  const asset = release.assets[`darwin-${arch}`];
  const dir = join("dist-native", "mas-opencode", arch);
  await mkdir(dir, { recursive: true });
  const staging = await mkdtemp(join(dir, ".staging-"));
  try {
    const archive = join(staging, "release.zip");
    await downloadArchive(asset, archive);
    const member = (await readZipDirectory(archive, 16)).find(entry => entry.name === "opencode");
    assert.ok(member, "Missing OpenCode executable");
    const file = join(staging, "opencode");
    await extractZipMember(archive, member, file);
    await checkDigest(file, asset.executableSha256);
    assert.deepEqual(await machOArchs(file), [LIPO_ARCH[arch]]);
    const requirement = [
      "=anchor apple generic",
      "certificate 1[field.1.2.840.113635.100.6.2.6] exists",
      "certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
      `certificate leaf[subject.OU] = "${release.macTeamId}"`,
    ].join(" and ");
    await run("/usr/bin/codesign", ["--verify", "--strict", "-R", requirement, file]);
    await chmod(file, 0o755);
    await rename(file, join(dir, "opencode"));
    console.log(`Verified OpenCode ${release.version} for macOS ${arch}.`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function openCodeHelper(contents) {
  const directory = join(contents, "Helpers");
  assert.ok((await lstat(directory)).isDirectory(), "Invalid Mac App Store helper directory");
  assert.deepEqual(await readdir(directory), ["opencode"], "Unexpected Mac App Store helper");
  const file = join(directory, "opencode");
  const info = await lstat(file);
  assert.ok(info.isFile() && (info.mode & 0o7777) === 0o755 && await isMachO(file), "Invalid OpenCode helper");
  return file;
}

// Signing replaces the upstream signature. Check each original slice before electron-builder signs it.
export async function checkOpenCodeInputs(contents, arch) {
  const file = await openCodeHelper(contents);
  const cpus = arch === "universal" ? architectures : [arch];
  assert.deepEqual((await machOArchs(file)).sort(), cpus.map(cpu => LIPO_ARCH[cpu]));
  const staging = await mkdtemp(join(tmpdir(), "mas-opencode-"));
  try {
    for (const cpu of cpus) {
      const slice = arch === "universal" ? join(staging, cpu) : file;
      if (slice !== file) await writeThinMachO(file, slice, LIPO_ARCH[cpu]);
      await checkDigest(slice, release.assets[`darwin-${cpu}`].executableSha256);
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  assert.equal(process.platform, "darwin", "Use a Mac to verify the OpenCode Developer ID.");
  for (const arch of architectures) await prepare(arch);
}

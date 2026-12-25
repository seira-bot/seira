// The macOS builds the app installs itself: downloaded from the pinned address, checked against the pinned hashes, and
// signed by the pinned Apple team. A new pin with another signer would fail every install on a Mac.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { OPENCODE_STANDALONE } from "../../server/drivers/acp/opencode-release.ts";
import { macSignerRequirement } from "../../server/mac-signer.ts";

const skip = process.platform !== "darwin" ? "runs on macOS only" : false;
const run = promisify(execFile);
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

async function download(url) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(90_000) });
      if (!response.ok) throw new Error(`${url} answered ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt === 4) throw error;
      await sleep(attempt * 10_000);
    }
  }
}

for (const platform of ["darwin-arm64", "darwin-x64"]) {
  test(`${OPENCODE_STANDALONE.name} ${OPENCODE_STANDALONE.version} for ${platform} is signed by the pinned team`, { skip, timeout: 480_000 }, async (t) => {
    const asset = OPENCODE_STANDALONE.assets[platform];
    const folder = await mkdtemp(join(tmpdir(), "seira-standalone-"));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const archive = await download(asset.url);
    assert.equal(sha256(archive), asset.sha256);
    assert.equal(archive.length, asset.approxBytes);
    await writeFile(join(folder, "build.zip"), archive);
    await run("/usr/bin/ditto", ["-x", "-k", join(folder, "build.zip"), folder]);
    const program = join(folder, asset.executable);
    assert.equal(sha256(await readFile(program)), asset.executableSha256);
    await run("/usr/bin/codesign", ["--verify", "--strict", "-R", macSignerRequirement(OPENCODE_STANDALONE.macTeamId), program]);
    await assert.rejects(run("/usr/bin/codesign", ["--verify", "--strict", "-R", macSignerRequirement("AAAAAAAAAA"), program]));
    if (platform !== `darwin-${process.arch}`) return;
    const { stdout } = await run(program, ["--version"], { env: { PATH: process.env.PATH, HOME: folder, ...OPENCODE_STANDALONE.runEnv } });
    assert.ok(stdout.includes(OPENCODE_STANDALONE.version), stdout);
  });
}

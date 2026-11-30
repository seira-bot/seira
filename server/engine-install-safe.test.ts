import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { enginesBinDir, enginesPrefix, installNpmEngine, npmCopyVersion } from "./engine-install.ts";
import { updateNpmEngineStaged } from "./engine-npm-update.ts";
import { resetPathCacheForTests } from "./env-path.ts";
import { removeTempDir } from "./testing/cleanup.ts";

// A stand-in npm that lays a global install out as npm does. FAKE_NPM_MODE: "broken" leaves a command that does not
// start (a platform package that was dropped); "enospc" removes the old package first, as npm does, then fails.
const FAKE_NPM = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_NPM_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'view') { console.log(process.env.FAKE_NPM_LATEST); process.exit(0); }
const mode = process.env.FAKE_NPM_MODE || 'ok';
const prefix = realpathSync(args[args.indexOf('--prefix') + 1]);
const spec = args[args.length - 1];
const pkg = spec.slice(0, spec.lastIndexOf('@'));
const version = spec.slice(spec.lastIndexOf('@') + 1);
const dir = join(prefix, 'lib', 'node_modules', ...pkg.split('/'));
rmSync(dir, { recursive: true, force: true });
if (mode === 'enospc') { console.error('npm ERR! code ENOSPC\\nnpm ERR! nospc ENOSPC: no space left on device'); process.exit(1); }
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: pkg, version, bin: { fakebin: 'cli.js' } }));
const body = mode === 'broken' ? 'console.error("Error: Missing optional dependency"); process.exit(1);' : 'console.log(' + JSON.stringify(version) + ');';
writeFileSync(join(dir, 'cli.js'), '#!/usr/bin/env node\\n' + body + '\\n', { mode: 0o755 });
mkdirSync(join(prefix, 'bin'), { recursive: true });
rmSync(join(prefix, 'bin', 'fakebin'), { force: true });
symlinkSync(join('..', 'lib', 'node_modules', ...pkg.split('/'), 'cli.js'), join(prefix, 'bin', 'fakebin'));
`;

describe.skipIf(process.platform === "win32")("an engine install that fails keeps the working copy", () => {
  let scratch = "";
  let base = "";
  let originalPath: string | undefined;

  beforeEach(async () => {
    scratch = mkdtempSync(join(tmpdir(), "seira-engine-safe-"));
    base = join(scratch, "data");
    const fakePath = join(scratch, "fake-path");
    mkdirSync(fakePath);
    writeFileSync(join(fakePath, "npm"), FAKE_NPM, { mode: 0o755 });
    chmodSync(join(fakePath, "npm"), 0o755);
    symlinkSync(process.execPath, join(fakePath, "node"));
    originalPath = process.env.PATH;
    process.env.PATH = `${fakePath}:/usr/bin:/bin`;
    process.env.FAKE_NPM_LOG = join(scratch, "npm.jsonl");
    writeFileSync(process.env.FAKE_NPM_LOG, "");
    delete process.env.FAKE_NPM_MODE;
    process.env.FAKE_NPM_LATEST = "2.0.0";
    resetPathCacheForTests();
    await installNpmEngine("fake-engine", { baseDir: base, cli: "fakebin", version: "1.0.0" });
  });
  afterEach(async () => {
    process.env.PATH = originalPath;
    delete process.env.FAKE_NPM_LOG;
    delete process.env.FAKE_NPM_MODE;
    delete process.env.FAKE_NPM_LATEST;
    resetPathCacheForTests();
    await removeTempDir(scratch);
  });

  const installs = () => readFileSync(process.env.FAKE_NPM_LOG!, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]).filter((args) => args[0] === "install");
  const oldCopyRuns = () => execFileSync(join(enginesBinDir(base), "fakebin"), ["--version"], { encoding: "utf8" }).trim();
  const leftovers = () => readdirSync(dirname(enginesPrefix(base))).filter((name) => name.startsWith(".npm-"));

  it("leaves the old command running when the new one does not start", async () => {
    process.env.FAKE_NPM_MODE = "broken";
    await expect(installNpmEngine("fake-engine", { baseDir: base, cli: "fakebin", version: "2.0.0" })).rejects.toThrow(/does not start/);
    expect(npmCopyVersion("fake-engine", base)).toBe("1.0.0");
    expect(oldCopyRuns()).toBe("1.0.0");
    expect(leftovers()).toEqual([]);
  });

  it("leaves the old command running when npm runs out of disk space", async () => {
    process.env.FAKE_NPM_MODE = "enospc";
    await expect(installNpmEngine("fake-engine", { baseDir: base, cli: "fakebin" })).rejects.toThrow(/ENOSPC/);
    expect(npmCopyVersion("fake-engine", base)).toBe("1.0.0");
    expect(oldCopyRuns()).toBe("1.0.0");
    expect(leftovers()).toEqual([]);
  });

  it("switches to the new copy when it starts, naming the newest version when none is asked for", async () => {
    await installNpmEngine("fake-engine", { baseDir: base, cli: "fakebin" });
    expect(installs().at(-1)).toContain("fake-engine@2.0.0");
    expect(oldCopyRuns()).toBe("2.0.0");
    expect(leftovers()).toEqual([]);
  });

  it("does not start an install when the disk is nearly full", async () => {
    const before = installs().length;
    await expect(installNpmEngine("fake-engine", { baseDir: base, cli: "fakebin", version: "2.0.0", freeBytes: () => 50 * 1024 ** 2 })).rejects.toThrow(/free disk space/);
    expect(installs()).toHaveLength(before);
    expect(oldCopyRuns()).toBe("1.0.0");
  });

  it("skips an automatic update when the disk is nearly full", async () => {
    const before = installs().length;
    await expect(updateNpmEngineStaged({ pkg: "fake-engine", version: "2.0.0", baseDir: base, cli: "fakebin", freeBytes: () => 50 * 1024 ** 2 })).rejects.toThrow(/free disk space/);
    expect(installs()).toHaveLength(before);
    expect(existsSync(join(enginesBinDir(base), "fakebin"))).toBe(true);
    expect(oldCopyRuns()).toBe("1.0.0");
  });
});

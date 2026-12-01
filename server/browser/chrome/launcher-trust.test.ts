// Security: the launcher judges a browser it found by search again before it reads the browser's identity, before a launcher
// script points at it, and at each later use. A probe that passes does not replace that check.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { removeTempDir } from "../../testing/cleanup.ts";
import type { ChromeIdentity } from "./identity.ts";
import { chromeForTestingExecutable, type installChromeForTesting } from "./install.ts";
import { ChromeLauncher } from "./launcher.ts";
import { chromeHost } from "./resolve.ts";
import type { IdentitySidecars } from "./sidecar.ts";

const folders: string[] = [];
afterAll(async () => { for (const folder of folders) await removeTempDir(folder); });

const identity = (): ChromeIdentity => ({
  userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
  userAgentMetadata: {
    brands: [{ brand: "Chromium", version: "158" }], fullVersionList: [{ brand: "Chromium", version: "158.0.1.2" }],
    fullVersion: "158.0.1.2", platform: "Linux", platformVersion: "6.8.0", architecture: "x86", model: "", mobile: false, bitness: "64", wow64: false, formFactors: ["Desktop"],
  },
});

/** A Linux server with one browser on PATH. `trusted` is what the server's program trust says about it at the moment. */
function server() {
  const root = mkdtempSync(join(tmpdir(), "seira-launcher-trust-"));
  folders.push(root);
  const chromium = join(root, "usr", "bin", "chromium");
  mkdirSync(dirname(chromium), { recursive: true });
  writeFileSync(chromium, "#!/bin/sh\n", { mode: 0o755 });
  const dataDir = join(root, "data");
  const env = { HOME: join(root, "home"), PATH: dirname(chromium) };
  const state = { trusted: true, checks: [] as string[] };
  const real = chromeHost({ dataDir, env, platform: "linux", arch: "x64", enginePath: () => env.PATH });
  const host = {
    ...real,
    exists: (path: string) => path.startsWith(root) && existsSync(path),
    list: (folder: string) => folder.startsWith(root) ? real.list(folder) : [],
    mayRun: (path: string) => { state.checks.push(path); return state.trusted && real.mayRun(path); },
  };
  const install = vi.fn(async (options: Parameters<typeof installChromeForTesting>[0]) => {
    const path = chromeForTestingExecutable(options.dataDir, options.pin);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 });
    return path;
  });
  const calibrated: string[] = [];
  const make = (calibrate?: (path: string) => void, checkLauncher: () => Promise<void> = async () => {}) => new ChromeLauncher({
    dataDir, env, platform: "linux", arch: "x64", host, engine: () => ({ managed: true }), install,
    calibrate: async (path: string) => { calibrated.push(path); calibrate?.(path); return identity(); },
    screen: async () => ({ width: 1440, height: 900 }), sidecars: { ensure: vi.fn(), forget: vi.fn(), attached: () => false } as unknown as IdentitySidecars,
    log: () => {}, checkLauncher,
  });
  return { chromium, state, install, calibrated, make };
}

describe.skipIf(process.platform === "win32")("the Chrome launcher and a browser found by search", () => {
  it("runs a trusted browser, and checks it before it is started and again before the launcher points at it", async () => {
    const s = server();
    const launcher = s.make();
    await launcher.prepare();
    expect(launcher.describe()).toBe("Chromium 158 (found on this server)");
    expect(readFileSync(launcher.path, "utf8")).toContain(s.chromium);
    expect(s.install).not.toHaveBeenCalled();
    expect(s.state.checks.filter((path) => path === s.chromium).length).toBeGreaterThanOrEqual(3);
  });

  it("never starts a browser the server may not run: the pinned download is used and the browser is not read", async () => {
    const s = server();
    s.state.trusted = false;
    const launcher = s.make();
    await launcher.prepare();
    expect(launcher.describe()).toContain("(downloaded)");
    expect(s.calibrated).toHaveLength(1);
    expect(s.calibrated.every((path) => path !== s.chromium)).toBe(true);
    expect(readFileSync(launcher.path, "utf8")).not.toContain(s.chromium);
  });

  it("does not take a passing probe for trust: a browser that changes while it is read is replaced by the download", async () => {
    const s = server();
    const launcher = s.make((path) => { if (path === s.chromium) s.state.trusted = false; });
    await launcher.prepare();
    expect(s.calibrated[0]).toBe(s.chromium);
    expect(s.install).toHaveBeenCalledOnce();
    expect(launcher.describe()).toContain("(downloaded)");
    expect(readFileSync(launcher.path, "utf8")).not.toContain(s.chromium);
  });

  it("sets up again when a browser that was ready stops being trusted, and does not keep the old launcher", async () => {
    const s = server();
    const launcher = s.make();
    await launcher.prepare();
    expect(readFileSync(launcher.path, "utf8")).toContain(s.chromium);
    s.state.trusted = false;
    await launcher.prepare();
    expect(launcher.describe()).toContain("(downloaded)");
    expect(readFileSync(launcher.path, "utf8")).not.toContain(s.chromium);
    await expect(launcher.binary()).resolves.toMatchObject({ source: "downloaded" });
  });

  // The browser changes (its fingerprint differs) so a ready launcher is prepared again.
  const change = (s: ReturnType<typeof server>) => writeFileSync(s.chromium, "#!/bin/sh\n# changed\n", { mode: 0o755 });
  const stateOf = (launcher: ChromeLauncher) => (launcher as unknown as { state: { kind: string; chrome?: { path: string } } }).state;

  it("fails closed when trust is lost while a new setup fails: the previous browser is not kept", async () => {
    const s = server();
    let lose = false;
    const launcher = s.make((path) => { if (lose && path === s.chromium) { s.state.trusted = false; throw new Error("cannot start"); } });
    await launcher.prepare();
    expect(stateOf(launcher)).toMatchObject({ kind: "ready", chrome: { path: s.chromium } });
    lose = true;
    change(s);
    s.install.mockRejectedValueOnce(new Error("download failed"));
    await launcher.prepare();
    expect(stateOf(launcher).kind).toBe("failed");
  });

  it("does not install a found browser that stops being trusted just before the setup ends", async () => {
    const s = server();
    const launcher = s.make(undefined, async () => { s.state.trusted = false; });
    await launcher.prepare();
    expect(stateOf(launcher).kind).toBe("failed");
    await expect(launcher.ready({ env: { AGENT_BROWSER_EXECUTABLE_PATH: launcher.path } } as never)).rejects.toThrow(/could not be started/);
  });

  it("keeps the previous browser when a new setup fails and trust is unchanged", async () => {
    const s = server();
    let fail = false;
    const launcher = s.make(() => { if (fail) throw new Error("cannot start"); });
    await launcher.prepare();
    fail = true;
    change(s);
    s.install.mockRejectedValueOnce(new Error("download failed"));
    await launcher.prepare();
    expect(stateOf(launcher)).toMatchObject({ kind: "ready", chrome: { path: s.chromium } });
    expect(launcher.describe()).toBe("Chromium 158 (found on this server)");
  });
});

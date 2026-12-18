import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { aliasTarget, clearWindowsShortPathCache, inStorePackage, isOwnNode, ownNode, SERVER_ROOT, SHORT_DIR_FAILURE_TTL_MS, SPAWNED_PROXIES, STORE_ALIAS, windowsShortPath } from "./proxy-paths.ts";

describe("local computer proxy runtime path", () => {
  it("resolves an existing TypeScript entry in development", () => {
    expect(SPAWNED_PROXIES.localComputer).toBe(join(SERVER_ROOT, "local-computer-proxy.ts"));
    expect(existsSync(SPAWNED_PROXIES.localComputer)).toBe(true);
  });

  it("is included in the server bundle entry points", () => {
    const script = readFileSync(join(SERVER_ROOT, "../scripts/bundle-server.mjs"), "utf8");
    const entryPoints = script.match(/const ENTRY_POINTS = \[([\s\S]*?)\];/)?.[1];
    expect(entryPoints).toMatch(/["']local-computer-proxy\.ts["']/);
  });

  it("resolves the bundled JavaScript sibling without a source tree", async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "seira-proxy-paths-")));
    try {
      await build({
        entryPoints: ["proxy-paths.ts", "local-computer-proxy.ts"].map((entry) => join(SERVER_ROOT, entry)),
        bundle: true,
        platform: "node",
        target: "node20",
        format: "esm",
        outdir: directory,
        logLevel: "silent",
      });
      const manifest = pathToFileURL(join(directory, "proxy-paths.js")).href;
      const output = execFileSync(process.execPath, ["--input-type=module", "-e", [
        `import { SERVER_ROOT, SPAWNED_PROXIES } from ${JSON.stringify(manifest)};`,
        "console.log(JSON.stringify({ root: SERVER_ROOT, localComputer: SPAWNED_PROXIES.localComputer }));",
      ].join("\n")], { encoding: "utf8", timeout: 10_000 });
      const packaged = JSON.parse(output);

      expect(packaged.root).toBe(directory);
      expect(packaged.localComputer).toBe(join(directory, "local-computer-proxy.js"));
      expect(existsSync(packaged.localComputer)).toBe(true);
      expect(existsSync(join(directory, "local-computer-proxy.ts"))).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("harness MCP proxy runtime path", () => {
  it("ships the one proxy the built-in browser and the cloud computer share", () => {
    expect(SPAWNED_PROXIES.harnessMcp).toBe(join(SERVER_ROOT, "harness-mcp-proxy.ts"));
    expect(existsSync(SPAWNED_PROXIES.harnessMcp)).toBe(true);
    const script = readFileSync(join(SERVER_ROOT, "../scripts/bundle-server.mjs"), "utf8");
    const entryPoints = script.match(/const ENTRY_POINTS = \[([\s\S]*?)\];/)?.[1];
    expect(entryPoints).toMatch(/["']harness-mcp-proxy\.ts["']/);
    expect(entryPoints).not.toMatch(/["']browser-proxy\.ts["']/);
  });
});

describe("the program that runs Seira's scripts for an engine", () => {
  const STORE_EXE = "C:\\Program Files\\WindowsApps\\PTGLOBALRAYAORISWIJAYA.Seira_1.1.195.0_x64__abcdefghjk123\\app\\Seira.exe";
  const env = { LOCALAPPDATA: "C:\\Users\\pat\\AppData\\Local" };
  const FAMILY_ALIAS = "C:\\Users\\pat\\AppData\\Local\\Microsoft\\WindowsApps\\PTGLOBALRAYAORISWIJAYA.Seira_abcdefghjk123\\seira-desktop.exe";
  const GLOBAL_ALIAS = "C:\\Users\\pat\\AppData\\Local\\Microsoft\\WindowsApps\\seira-desktop.exe";

  it("names the alias the Store manifest declares", () => {
    const manifest = readFileSync(join(SERVER_ROOT, "../scripts/appx-manifest.mjs"), "utf8");
    expect(manifest).toContain(`export const APP_EXECUTION_ALIAS = ${JSON.stringify(STORE_ALIAS)};`);
  });

  it("starts a Store package through the alias in its package family folder", () => {
    expect(ownNode(STORE_EXE, env, (path) => (path === FAMILY_ALIAS ? STORE_EXE : null))).toBe(FAMILY_ALIAS);
  });

  it("matches the alias target without regard to letter case", () => {
    expect(ownNode(STORE_EXE, env, () => STORE_EXE.toLowerCase())).toBe(FAMILY_ALIAS);
  });

  it("keeps the executable when the alias leads to another program", () => {
    expect(ownNode(STORE_EXE, env, () => "C:\\Users\\pat\\AppData\\Local\\Temp\\other.exe")).toBe(STORE_EXE);
    expect(ownNode(STORE_EXE, env, () => STORE_EXE.replace("1.1.195.0", "1.1.194.0"))).toBe(STORE_EXE);
  });

  it("keeps the executable when the package has no alias", () => {
    expect(ownNode(STORE_EXE, env, () => null)).toBe(STORE_EXE);
    expect(ownNode(STORE_EXE, {}, () => STORE_EXE)).toBe(STORE_EXE);
  });

  it("never uses the alias folder on the PATH, which any package or program may fill", () => {
    const asked: string[] = [];
    ownNode(STORE_EXE, env, (path) => (asked.push(path), null));
    expect(asked).toEqual([FAMILY_ALIAS]);
    expect(asked).not.toContain(GLOBAL_ALIAS);
  });

  it("reads the alias again for each launch, so an alias changed later is not used", () => {
    let leadsTo = STORE_EXE;
    const target = () => leadsTo;
    expect(ownNode(STORE_EXE, env, target)).toBe(FAMILY_ALIAS);
    leadsTo = "C:\\Users\\pat\\AppData\\Local\\Temp\\other.exe";
    expect(ownNode(STORE_EXE, env, target)).toBe(STORE_EXE);
  });

  it("is computed when a launch is built, never kept in a module constant", () => {
    const kept = /^(?:export\s+)?(?:const|let|var)\s+\w+\s*=\s*ownNode\(/m;
    const offenders = readdirSync(SERVER_ROOT, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.includes("node_modules"))
      .filter((file) => kept.test(readFileSync(join(SERVER_ROOT, file), "utf8")));
    expect(offenders).toEqual([]);
  });

  it("knows its own commands by the executable and by the alias path", () => {
    expect(isOwnNode(STORE_EXE, STORE_EXE, env)).toBe(true);
    expect(isOwnNode(FAMILY_ALIAS, STORE_EXE, env)).toBe(true);
    expect(isOwnNode(GLOBAL_ALIAS, STORE_EXE, env)).toBe(false);
    expect(isOwnNode("C:\\Windows\\System32\\cmd.exe", STORE_EXE, env)).toBe(false);
  });

  it("tells a Store package's program or alias from any other program", () => {
    expect(inStorePackage(STORE_EXE)).toBe(true);
    expect(inStorePackage(FAMILY_ALIAS)).toBe(true);
    expect(inStorePackage("C:\\Program Files\\nodejs\\node.exe")).toBe(false);
    expect(inStorePackage("C:\\Users\\pat\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe")).toBe(false);
    expect(inStorePackage("C:\\Program Files\\WindowsApps\\Other.Tool_1.0.0.0_x64__abcdefghjk123\\tool.exe")).toBe(false);
    expect(inStorePackage("C:\\Users\\pat\\AppData\\Local\\Programs\\Seira\\Seira.exe")).toBe(false);
  });

  it("reads the target of a link", () => {
    const folder = mkdtempSync(join(tmpdir(), "seira-alias-"));
    try {
      writeFileSync(join(folder, "Seira.exe"), "");
      symlinkSync(join(folder, "Seira.exe"), join(folder, STORE_ALIAS));
      expect(aliasTarget(join(folder, STORE_ALIAS))).toBe(join(folder, "Seira.exe"));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("reads no target for a plain file", () => {
    const folder = mkdtempSync(join(tmpdir(), "seira-alias-"));
    try {
      writeFileSync(join(folder, STORE_ALIAS), "");
      expect(aliasTarget(join(folder, STORE_ALIAS))).toBeNull();
      expect(aliasTarget(join(folder, "missing.exe"))).toBeNull();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it.each([
    "C:\\Users\\pat\\AppData\\Local\\Programs\\Seira\\Seira.exe",
    "/opt/Seira/seira",
    "/usr/bin/node",
  ])("keeps %s, which any program may start", (execPath) => {
    expect(ownNode(execPath, env, () => execPath)).toBe(execPath);
  });

  it("uses the 8.3 short path for a Store alias when LOCALAPPDATA contains spaces", () => {
    const spacedEnv = { LOCALAPPDATA: "C:\\Users\\First Last\\AppData\\Local" };
    const shortAlias = "C:\\Users\\FIRSTL~1\\AppData\\Local\\Microsoft\\WindowsApps\\PTGLOBALRAYAORISWIJAYA.Seira_abcdefghjk123\\seira-desktop.exe";
    const shortened: string[] = [];
    const askedTargets: string[] = [];
    const resolved = ownNode(
      STORE_EXE,
      spacedEnv,
      (path) => (askedTargets.push(path), path === shortAlias ? STORE_EXE : null),
      (dir) => (shortened.push(dir), dir === spacedEnv.LOCALAPPDATA ? "C:\\Users\\FIRSTL~1\\AppData\\Local" : null),
    );
    expect(resolved).toBe(shortAlias);
    expect(resolved).not.toMatch(/\s/);
    expect(shortened).toEqual([spacedEnv.LOCALAPPDATA]);
    expect(askedTargets).toEqual([shortAlias]);
    expect(inStorePackage(resolved)).toBe(true);
    expect(isOwnNode(resolved, STORE_EXE, spacedEnv, () => "C:\\Users\\FIRSTL~1\\AppData\\Local")).toBe(true);
  });

  it("does not query a short path when the Store alias already has no spaces", () => {
    let queried = false;
    const resolved = ownNode(
      STORE_EXE,
      env,
      (path) => (path === FAMILY_ALIAS ? STORE_EXE : null),
      () => { queried = true; return "C:\\Users\\PAT~1\\AppData\\Local"; },
    );
    expect(resolved).toBe(FAMILY_ALIAS);
    expect(queried).toBe(false);
  });

  it("rejects a shortened Store alias whose target leads to another program", () => {
    const spacedEnv = { LOCALAPPDATA: "C:\\Users\\First Last\\AppData\\Local" };
    const resolved = ownNode(
      STORE_EXE,
      spacedEnv,
      () => "C:\\Users\\First Last\\AppData\\Local\\Temp\\other.exe",
      () => "C:\\Users\\FIRSTL~1\\AppData\\Local",
    );
    expect(resolved).toBe(STORE_EXE);
  });

  it("falls back to the long alias when 8.3 short names are unavailable or still have spaces", () => {
    const spacedEnv = { LOCALAPPDATA: "C:\\Users\\First Last\\AppData\\Local" };
    const spacedAlias = "C:\\Users\\First Last\\AppData\\Local\\Microsoft\\WindowsApps\\PTGLOBALRAYAORISWIJAYA.Seira_abcdefghjk123\\seira-desktop.exe";
    const stillSpacedShort = "C:\\Users\\FIRST LAST~1\\AppData\\Local";
    const stillSpacedShortAlias = "C:\\Users\\FIRST LAST~1\\AppData\\Local\\Microsoft\\WindowsApps\\PTGLOBALRAYAORISWIJAYA.Seira_abcdefghjk123\\seira-desktop.exe";
    const askedTargets: string[] = [];
    expect(ownNode(STORE_EXE, spacedEnv, (path) => (path === spacedAlias ? STORE_EXE : null), () => null)).toBe(spacedAlias);
    expect(ownNode(
      STORE_EXE,
      spacedEnv,
      (path) => (askedTargets.push(path), STORE_EXE),
      () => stillSpacedShort,
    )).toBe(spacedAlias);
    expect(askedTargets).toEqual([spacedAlias]);
    expect(isOwnNode(stillSpacedShortAlias, STORE_EXE, spacedEnv, () => stillSpacedShort)).toBe(false);
  });

  it("rejects spaced results and caches short-path failures for a short TTL", () => {
    clearWindowsShortPathCache();
    let clock = 1_000;
    let calls = 0;
    const dir = "C:\\Users\\First Last\\AppData\\Local";

    // Spaced result is rejected and negatively cached.
    expect(windowsShortPath(dir, {
      platform: "win32",
      exists: () => true,
      now: () => clock,
      query: () => { calls++; return "C:\\Users\\FIRST LAST~1\\AppData\\Local"; },
    })).toBeNull();
    expect(calls).toBe(1);

    // Within TTL, does not invoke PowerShell/query again.
    clock += SHORT_DIR_FAILURE_TTL_MS - 1;
    expect(windowsShortPath(dir, {
      platform: "win32",
      exists: () => true,
      now: () => clock,
      query: () => { calls++; return "C:\\Users\\FIRSTL~1\\AppData\\Local"; },
    })).toBeNull();
    expect(calls).toBe(1);

    // After TTL expires, throws are also negatively cached.
    clock += 1;
    expect(windowsShortPath(dir, {
      platform: "win32",
      exists: () => true,
      now: () => clock,
      query: () => { calls++; throw new Error("PowerShell blocked by policy"); },
    })).toBeNull();
    expect(calls).toBe(2);

    // Still cached within the new failure window.
    clock += 10_000;
    expect(windowsShortPath(dir, {
      platform: "win32",
      exists: () => true,
      now: () => clock,
      query: () => { calls++; return "C:\\Users\\FIRSTL~1\\AppData\\Local"; },
    })).toBeNull();
    expect(calls).toBe(2);

    // After TTL expires again, a valid space-free short path succeeds and is cached.
    clock += SHORT_DIR_FAILURE_TTL_MS;
    expect(windowsShortPath(dir, {
      platform: "win32",
      exists: () => true,
      now: () => clock,
      query: () => { calls++; return "C:\\Users\\FIRSTL~1\\AppData\\Local"; },
    })).toBe("C:\\Users\\FIRSTL~1\\AppData\\Local");
    expect(calls).toBe(3);

    expect(windowsShortPath(dir, {
      platform: "win32",
      exists: () => true,
      now: () => clock + SHORT_DIR_FAILURE_TTL_MS * 10,
      query: () => { calls++; return "C:\\Users\\OTHER~1\\AppData\\Local"; },
    })).toBe("C:\\Users\\FIRSTL~1\\AppData\\Local");
    expect(calls).toBe(3);
    clearWindowsShortPathCache();
  });

  it("recognizes both long and 8.3 Store alias spellings in isOwnNode", () => {
    const spacedEnv = { LOCALAPPDATA: "C:\\Users\\First Last\\AppData\\Local" };
    const spacedAlias = "C:\\Users\\First Last\\AppData\\Local\\Microsoft\\WindowsApps\\PTGLOBALRAYAORISWIJAYA.Seira_abcdefghjk123\\seira-desktop.exe";
    const shortAlias = "C:\\Users\\FIRSTL~1\\AppData\\Local\\Microsoft\\WindowsApps\\PTGLOBALRAYAORISWIJAYA.Seira_abcdefghjk123\\seira-desktop.exe";
    const shortGlobal = "C:\\Users\\FIRSTL~1\\AppData\\Local\\Microsoft\\WindowsApps\\seira-desktop.exe";
    const shorten = () => "C:\\Users\\FIRSTL~1\\AppData\\Local";
    expect(isOwnNode(spacedAlias, STORE_EXE, spacedEnv, shorten)).toBe(true);
    expect(isOwnNode(shortAlias, STORE_EXE, spacedEnv, shorten)).toBe(true);
    expect(isOwnNode(shortGlobal, STORE_EXE, spacedEnv, shorten)).toBe(false);
  });

  it.runIf(process.platform === "win32")("resolves a real Windows folder with spaces to a space-free 8.3 short path", () => {
    const base = mkdtempSync(join(tmpdir(), "seira short test "));
    const folder = join(base, "First & (Last)");
    mkdirSync(folder, { recursive: true });
    try {
      const shortDir = windowsShortPath(folder);
      if (shortDir !== null) {
        expect(shortDir).not.toMatch(/\s/);
        expect(realpathSync.native(shortDir).toLowerCase()).toBe(realpathSync.native(folder).toLowerCase());
      }
      expect(windowsShortPath(join(base, "does-not-exist"))).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

// Security: a browser found by search on a Linux server is run outside the bot box, so it must pass the server's program
// trust (bot-box/program-trust.ts): an absolute executable file, with no link on its way into a place the bots can write.
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { distrustHomePrograms } from "../../bot-box/program-trust.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { chromeForTestingPin } from "./install.ts";
import { chromeHost, resolveChromePlan } from "./resolve.ts";

const folders: string[] = [];
afterAll(async () => { for (const folder of folders) await removeTempDir(folder); });
const startDir = process.cwd();
afterEach(() => { distrustHomePrograms(null); process.chdir(startDir); });

const posix = process.platform !== "win32";
const pin = chromeForTestingPin("linux", "x64");

/** A server: `usr` holds what the bots cannot write, `home` what a boxed bot can. */
function server() {
  const root = mkdtempSync(join(tmpdir(), "seira-trust-"));
  folders.push(root);
  const usr = join(root, "usr", "bin"), home = join(root, "home"), data = join(home, ".seira");
  const local = join(home, ".local", "bin");
  for (const dir of [usr, local, data]) mkdirSync(dir, { recursive: true });
  const program = (dir: string, name: string, mode = 0o755) => {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, "#!/bin/sh\n", { mode });
    chmodSync(file, mode);
    return file;
  };
  // Real files, but not the machine's own Google Chrome or Chrome policies, which would change the plan.
  const plan = (env: NodeJS.ProcessEnv) => {
    const real = chromeHost({ dataDir: data, env: { HOME: home, ...env }, platform: "linux", arch: "x64" });
    const host = { ...real, exists: (path: string) => !path.startsWith("/opt/google") && real.exists(path), list: (directory: string) => directory.startsWith("/etc/opt") ? [] : real.list(directory) };
    return resolveChromePlan(host, { managed: true });
  };
  const boxOn = () => distrustHomePrograms(home, [data], []);
  return { root, usr, home, local, data, program, plan, boxOn };
}

const found = (path: string) => ({ kind: "chrome", chrome: { path, source: "found" }, fallback: pin });
const download = { kind: "download", pin };

describe.skipIf(!posix)("a browser found on a Linux server", () => {
  it("is refused when its path is relative, or it is not an executable file", () => {
    const s = server();
    const absolute = s.program(s.usr, "chromium");
    expect(s.plan({ PATH: s.usr })).toEqual(found(absolute));
    // A relative PATH entry, even one that leads to a real browser from the server's folder, is never searched.
    process.chdir(s.usr);
    expect(s.plan({ PATH: "." })).toEqual(download);
    expect(s.plan({ PATH: ".:bin::" })).toEqual(download);
    expect(s.plan({ PATH: s.usr, PUPPETEER_CACHE_DIR: "relative/cache", PLAYWRIGHT_BROWSERS_PATH: "relative/pw" })).toEqual(found(absolute));
    const plain = server();
    plain.program(plain.usr, "chromium", 0o644);
    expect(plain.plan({ PATH: plain.usr }), "a file nobody may execute").toEqual(download);
    mkdirSync(join(plain.usr, "google-chrome"));
    expect(plain.plan({ PATH: plain.usr }), "a folder with a browser's name").toEqual(download);
    const cache = server();
    cache.program(join(cache.root, "pw", "chromium-1200", "chrome-linux"), "chrome", 0o600);
    expect(cache.plan({ PATH: cache.usr, PLAYWRIGHT_BROWSERS_PATH: join(cache.root, "pw") })).toEqual(download);
  });

  it("is refused when a link on its way leads into a place a boxed bot can write, and a later trusted browser is used", () => {
    const s = server();
    s.boxOn();
    const planted = s.program(s.local, "chromium");
    const trustedFolder = join(s.root, "opt");
    const trusted = s.program(trustedFolder, "chromium");
    // The browser itself is in the home folder.
    expect(s.plan({ PATH: s.local })).toEqual(download);
    // A link in a trusted folder to a file a bot wrote.
    symlinkSync(planted, join(s.usr, "chromium"));
    expect(s.plan({ PATH: s.usr })).toEqual(download);
    // A link in a folder a bot wrote, to a trusted file: the bot can change where it leads.
    symlinkSync(trusted, join(s.local, "google-chrome"));
    expect(s.plan({ PATH: s.local })).toEqual(download);
    // A link to the folder: the file looks trusted, but its folder is the bots'.
    const linked = join(s.root, "linked");
    symlinkSync(s.local, linked);
    expect(s.plan({ PATH: linked })).toEqual(download);
    // Untrusted entries come first in PATH; the trusted copy after them is the one that runs.
    expect(s.plan({ PATH: [s.local, s.usr, trustedFolder].join(":") })).toEqual(found(trusted));
  });

  it("is refused in the Puppeteer and Playwright caches when the cache is in a folder a boxed bot can write, and kept when it is not", () => {
    const s = server();
    const puppeteer = s.program(join(s.home, ".cache", "puppeteer", "chrome", "linux-153.0.8010.47", "chrome-linux64"), "chrome");
    s.program(join(s.home, ".cache", "ms-playwright", "chromium-1200", "chrome-linux"), "chrome");
    expect(s.plan({ PATH: s.usr }), "box off").toEqual(found(puppeteer));
    s.boxOn();
    expect(s.plan({ PATH: s.usr }), "box on, both caches").toEqual(download);
    expect(s.plan({ PATH: s.usr, PUPPETEER_CACHE_DIR: join(s.home, ".cache", "puppeteer") })).toEqual(download);
    expect(s.plan({ PATH: s.usr, PLAYWRIGHT_BROWSERS_PATH: join(s.home, ".cache", "ms-playwright") })).toEqual(download);
    // The same caches outside the folder the bots write are trusted, for both engines.
    const shared = join(s.root, "shared");
    const trustedPuppeteer = s.program(join(shared, "puppeteer", "chrome", "linux-153.0.8010.47", "chrome-linux64"), "chrome");
    const trustedPlaywright = s.program(join(shared, "pw", "chromium-1200", "chrome-linux64"), "chrome");
    expect(s.plan({ PATH: s.usr, PUPPETEER_CACHE_DIR: join(shared, "puppeteer") })).toEqual(found(trustedPuppeteer));
    expect(s.plan({ PATH: s.usr, PLAYWRIGHT_BROWSERS_PATH: join(shared, "pw") })).toEqual(found(trustedPlaywright));
    // A cache entry that is a link into the bots' folder is refused.
    const only = server();
    only.boxOn();
    only.program(join(only.home, "x", "chromium-1200", "chrome-linux"), "chrome");
    mkdirSync(join(only.root, "pw"), { recursive: true });
    symlinkSync(join(only.home, "x", "chromium-1200"), join(only.root, "pw", "chromium-1200"));
    expect(only.plan({ PATH: only.usr, PLAYWRIGHT_BROWSERS_PATH: join(only.root, "pw") })).toEqual(download);
  });

  it("is kept when it is trusted: a regular executable file outside the folders the bots write", () => {
    const s = server();
    const chromium = s.program(s.usr, "chromium");
    expect(s.plan({ PATH: s.usr })).toEqual(found(chromium));
    s.boxOn();
    expect(s.plan({ PATH: s.usr })).toEqual(found(chromium));
    // A link whose every step is in a trusted place is as trusted as its file.
    const alias = join(s.root, "opt");
    mkdirSync(alias);
    symlinkSync(chromium, join(alias, "google-chrome"));
    expect(s.plan({ PATH: alias })).toEqual(found(join(alias, "google-chrome")));
  });
});

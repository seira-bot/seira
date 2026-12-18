// Resolve spawned proxies only here: esbuild inlines modules into entry bundles, so a relative path must be anchored at the server root.
import { execFileSync } from "node:child_process";
import { existsSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";

export const SERVER_ROOT = dirname(fileURLToPath(import.meta.url));

export function resolveProxy(relative: string): string {
  const source = join(SERVER_ROOT, `${relative}.ts`);
  return existsSync(source) ? source : join(SERVER_ROOT, `${relative}.js`);
}

export const SPAWNED_PROXIES = {
  harnessMcp: resolveProxy("harness-mcp-proxy"),
  localComputer: resolveProxy("local-computer-proxy"),
  hostFiles: resolveProxy("host-files-proxy"),
  permission: resolveProxy("permission-proxy"),
  containerMcp: resolveProxy("container-mcp"),
  vpsContainerMcp: resolveProxy("vps-container-mcp"),
  agents: resolveProxy("drivers/agents-proxy"),
  dweb: resolveProxy("drivers/dweb-proxy"),
  connectors: resolveProxy("connector-proxy"),
  mcpGate: resolveProxy("mcp-gate"),
  mcpRemote: resolveProxy("mcp-remote-proxy"),
  phone: resolveProxy("drivers/phone-proxy"),
  chatgptPlanToken: resolveProxy("drivers/chatgpt-plan-token-command"),
  hook: resolveProxy("hooks/seira-hook"),
  piMcpExtension: resolveProxy("drivers/pi-mcp-extension"),
} as const;

// in the packaged app process.execPath is Electron — run the proxy as node
export const AGENTS_NODE_FLAG = { ELECTRON_RUN_AS_NODE: "1" };

export const STORE_ALIAS = "seira-desktop.exe";

const STORE_PACKAGE_FOLDER = /\\WindowsApps\\([^\\_]+)_[^\\]*_([a-z0-9]{13})\\/i;

/** Where an app execution alias leads. Node reads an alias as a link to the executable it starts. */
export function aliasTarget(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

interface ShortDirCacheEntry {
  value: string | null;
  expiresAt: number | null;
}

const shortDirCache = new Map<string, ShortDirCacheEntry>();
export const SHORT_DIR_FAILURE_TTL_MS = 60_000;
const WINDOWS_SHORT_PATH_SCRIPT =
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; (New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:SEIRA_SHORT_PATH).ShortPath";

function sameWinPath(left: string, right: string): boolean {
  return win32.normalize(left).toLowerCase() === win32.normalize(right).toLowerCase();
}

function queryWindowsShortPath(key: string): string | null {
  const out = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SHORT_PATH_SCRIPT],
    {
      env: { ...process.env, SEIRA_SHORT_PATH: key },
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
    },
  ).trim();
  if (!out || /\s/.test(out)) return null;
  if (!sameWinPath(realpathSync.native(out), realpathSync.native(key))) return null;
  return out;
}

/** Clear the cached 8.3 short-path lookups (for tests). */
export function clearWindowsShortPathCache(): void {
  shortDirCache.clear();
}

/** Windows 8.3 short path for an existing folder, or null when unavailable. Cached per folder (with a short TTL on
 * failures so blocked PowerShell policy does not stall every MCP descriptor in a turn); the alias target itself is
 * still verified fresh on every ownNode() call. */
export function windowsShortPath(
  dir: string,
  options?: {
    platform?: NodeJS.Platform;
    exists?: (path: string) => boolean;
    query?: (normalizedDir: string) => string | null;
    now?: () => number;
    failureTtlMs?: number;
  },
): string | null {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32" || !dir) return null;
  const key = win32.normalize(dir);
  const now = options?.now ?? Date.now;
  const cached = shortDirCache.get(key);
  if (cached !== undefined) {
    if (cached.expiresAt === null || now() < cached.expiresAt) return cached.value;
    shortDirCache.delete(key);
  }
  const exists = options?.exists ?? existsSync;
  if (!exists(key)) return null;
  const query = options?.query ?? queryWindowsShortPath;
  const failureTtlMs = options?.failureTtlMs ?? SHORT_DIR_FAILURE_TTL_MS;
  try {
    const out = query(key);
    if (!out || /\s/.test(out)) {
      if (shortDirCache.size >= 32) shortDirCache.clear();
      shortDirCache.set(key, { value: null, expiresAt: now() + failureTtlMs });
      return null;
    }
    if (shortDirCache.size >= 32) shortDirCache.clear();
    shortDirCache.set(key, { value: out, expiresAt: null });
    return out;
  } catch {
    if (shortDirCache.size >= 32) shortDirCache.clear();
    shortDirCache.set(key, { value: null, expiresAt: now() + failureTtlMs });
    return null;
  }
}

function storeAlias(execPath: string, env: NodeJS.ProcessEnv): string | null {
  const folder = STORE_PACKAGE_FOLDER.exec(execPath);
  const localAppData = env.LOCALAPPDATA;
  return folder && localAppData ? win32.join(localAppData, "Microsoft", "WindowsApps", `${folder[1]}_${folder[2]}`, STORE_ALIAS) : null;
}

function shortStoreAlias(execPath: string, env: NodeJS.ProcessEnv, shortPath: (path: string) => string | null): string | null {
  const folder = STORE_PACKAGE_FOLDER.exec(execPath);
  const localAppData = env.LOCALAPPDATA;
  if (!folder || !localAppData || !/\s/.test(localAppData)) return null;
  const shortLocalAppData = shortPath(localAppData);
  if (!shortLocalAppData || /\s/.test(shortLocalAppData)) return null;
  return win32.join(shortLocalAppData, "Microsoft", "WindowsApps", `${folder[1]}_${folder[2]}`, STORE_ALIAS);
}

/** The program that runs Seira's scripts for another program, such as an agent engine. On Windows 10 a program outside a
 * Microsoft Store package cannot start the package's executable by its full path under WindowsApps (ERROR_ACCESS_DENIED,
 * which Node and Bun report as EPERM). The app execution alias starts it from anywhere. Windows keeps the alias of each
 * package in a folder named after its package family, also when the person turns the alias off in Settings.
 * When the user profile path contains spaces, spawning the app execution alias can split argv[0] at the space, so the
 * space-containing LOCALAPPDATA prefix is shortened to its Windows 8.3 path while keeping `\WindowsApps\...` intact.
 * Security: the user can write to that folder, so the alias is used only when it leads to this executable. Each call reads
 * the alias again; call it for each launch configuration and never keep the result. */
export function ownNode(
  execPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
  target: (path: string) => string | null = aliasTarget,
  shortPath: (path: string) => string | null = windowsShortPath,
): string {
  const alias = storeAlias(execPath, env);
  if (!alias) return execPath;
  if (/\s/.test(alias)) {
    const shortened = shortStoreAlias(execPath, env, shortPath);
    const shortLeadsTo = shortened && target(shortened);
    if (shortened && shortLeadsTo && sameWinPath(shortLeadsTo, execPath)) return shortened;
  }
  const leadsTo = target(alias);
  return leadsTo && sameWinPath(leadsTo, execPath) ? alias : execPath;
}

/** Whether a program is the executable or the app execution alias of Seira's own Microsoft Store package. A program of
 * another package under WindowsApps (a Python alias, winget) is not. */
export function inStorePackage(command: string): boolean {
  return /\\WindowsApps\\[^\\]*\.Seira_/i.test(command);
}

/** A command that runs one of Seira's scripts. */
export function isOwnNode(
  command: string,
  execPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
  shortPath: (path: string) => string | null = windowsShortPath,
): boolean {
  if (command === execPath) return true;
  const alias = storeAlias(execPath, env);
  if (!alias) return false;
  if (command === alias) return true;
  if (/\s/.test(alias)) {
    const shortened = shortStoreAlias(execPath, env, shortPath);
    if (shortened && command === shortened) return true;
  }
  return false;
}

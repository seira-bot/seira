// "Free up" on the old update downloads. Security: only the updater's own cache folder is emptied, the page names no
// path, and a link in it is removed, never what it points at.
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { isNewerVersion } from "./updater-coordinator.mjs";

/** Where electron-updater keeps its downloads. Keep in parity with updaterCacheDir in server/storage-report.ts. */
export function updateDownloadsDir(platform = process.platform, env = process.env, home = os.homedir()) {
  const base = platform === "win32" ? env.LOCALAPPDATA || path.join(home, "AppData", "Local")
    : platform === "darwin" ? path.join(home, "Library", "Caches")
      : env.XDG_CACHE_HOME || path.join(home, ".cache");
  return path.join(base, "seira-updater");
}

async function bytesUnder(target) {
  const stats = await fsp.lstat(target).catch(() => null);
  if (stats?.isFile()) return stats.size;
  if (!stats?.isDirectory()) return 0;
  let total = 0;
  for (const name of await fsp.readdir(target).catch(() => [])) total += await bytesUnder(path.join(target, name));
  return total;
}

/** A download that an earlier run of the app finished and nobody installed. A record that cannot be read counts as one. */
async function waitsFromEarlier(dir, version) {
  let text;
  try { text = await fsp.readFile(path.join(dir, "pending", "update-info.json"), "utf8"); } catch (error) { return error?.code !== "ENOENT"; }
  try {
    const found = /\d+\.\d+\.\d+(?:-(?:alpha|beta|rc|next)[.\d]*)?/.exec(JSON.parse(text).fileName)?.[0];
    return !found || isNewerVersion(found.replace(/\.$/, ""), version);
  } catch { return true; }
}

/** Empties the folder and says how much that freed, or `{ waiting: true }` when an update in it still waits. The caller
 * makes sure that no download or install runs meanwhile (updater-coordinator.mjs `whileIdle`). */
export async function freeUpdateDownloads({ dir = updateDownloadsDir(), version }) {
  const stats = await fsp.lstat(dir).catch(() => null);
  if (!stats?.isDirectory()) return { freedBytes: 0, leftBytes: 0 };
  if (await waitsFromEarlier(dir, version)) return { waiting: true };
  const before = await bytesUnder(dir);
  for (const name of await fsp.readdir(dir)) await fsp.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {});
  const leftBytes = await bytesUnder(dir);
  return { freedBytes: Math.max(0, before - leftBytes), leftBytes };
}

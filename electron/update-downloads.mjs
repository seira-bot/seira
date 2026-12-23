// "Free up" on the old update downloads. Security: only the updater's own cache folder goes, and the page names no path.
// It moves aside in one step before the delete, so a link put in its place meanwhile moves or is removed as a link.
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

/** A download that an earlier run of the app finished and nobody installed. A record that names no version counts as one;
 * the updater throws a broken one away itself, with the download. */
async function waitsFromEarlier(dir, version) {
  let text;
  try { text = await fsp.readFile(path.join(dir, "pending", "update-info.json"), "utf8"); } catch (error) { return error?.code !== "ENOENT"; }
  let record;
  try { record = JSON.parse(text); } catch { return false; }
  const found = /\d+\.\d+\.\d+(?:-(?:alpha|beta|rc|next)[.\d]*)?/.exec(record?.fileName)?.[0];
  return !found || isNewerVersion(found.replace(/\.$/, ""), version);
}

/** Deletes the folder, which the updater makes again when it needs it, and says how much that freed, or `{ waiting: true }` when an update in it still waits. The caller
 * makes sure that no download or install runs meanwhile (updater-coordinator.mjs `whileIdle`). */
export async function freeUpdateDownloads({ dir = updateDownloadsDir(), version }) {
  const stats = await fsp.lstat(dir).catch(() => null);
  if (!stats?.isDirectory()) return { freedBytes: 0, leftBytes: 0 };
  if (await waitsFromEarlier(dir, version)) return { waiting: true };
  const before = await bytesUnder(dir);
  const aside = `${dir}.removing`;
  await fsp.rm(aside, { recursive: true, force: true });
  await fsp.rename(dir, aside);
  let leftBytes = 0;
  try { await fsp.rm(aside, { recursive: true, force: true }); } catch {
    // Back to where its size is shown and the next click finds it.
    leftBytes = await bytesUnder(aside);
    await fsp.rename(aside, dir).catch(() => {});
  }
  return { freedBytes: Math.max(0, before - leftBytes), leftBytes };
}

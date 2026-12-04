import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { accessCause } from "./delete-everything-access.mjs";

const SID = /^S-1-\d+(-\d+)+$/;
const FILE_ID = /^[1-9]\d*$/;
const DENIED = new Set(["EPERM", "EACCES"]);

/** The highest folder at or above `dir` on the device of `dir`. */
function volumeTop(dir, fsApi) {
  const dev = String(fsApi.lstatSync(dir).dev);
  let top = dir;
  for (let parent = path.dirname(top); parent !== top && String(fsApi.lstatSync(parent).dev) === dev; parent = path.dirname(top)) top = parent;
  return top;
}

function volumeTrash(dir, owner, fsApi) {
  try {
    return [path.join(volumeTop(dir, fsApi), ".Trashes", owner)];
  } catch {
    return [];
  }
}

/**
 * The folders whose top level holds a folder after the system Trash took it:
 * - Linux, by the FreeDesktop Trash specification: $XDG_DATA_HOME/Trash/files, then <mount point>/.Trash/<uid>/files
 *   and <mount point>/.Trash-<uid>/files for the mount that holds the folder;
 * - macOS: ~/.Trash, then <volume>/.Trashes/<uid>;
 * - Windows: <drive root>\$Recycle.Bin\<user SID>.
 * `proof` is what the access check recorded: the mount point on Linux and the user SID on Windows.
 */
export function systemTrashFolders({ platform = process.platform, home = os.homedir(), env = process.env, uid = process.getuid?.(), fsApi = fs } = {}) {
  const owner = Number.isSafeInteger(uid) && uid >= 0 ? String(uid) : null;
  return (bound, proof = {}) => {
    if (platform === "linux") {
      const dataHome = typeof env.XDG_DATA_HOME === "string" && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(home, ".local", "share");
      const top = proof.mountPoint;
      const onVolume = typeof top === "string" && owner !== null ? [path.join(top, ".Trash", owner, "files"), path.join(top, `.Trash-${owner}`, "files")] : [];
      return [path.join(dataHome, "Trash", "files"), ...onVolume];
    }
    if (platform === "darwin") return [path.join(home, ".Trash"), ...(owner === null ? [] : volumeTrash(path.dirname(bound), owner, fsApi))];
    if (platform === "win32") return typeof proof.userSid === "string" && SID.test(proof.userSid) ? [path.win32.join(path.win32.parse(bound).root, "$Recycle.Bin", proof.userSid)] : [];
    return [];
  };
}

/** The code of an expected refusal: the system denied a read of a Trash folder or of its access rules. */
export const ARRIVAL_DENIED = "denied";

const cause = (code, detail) => ({ code, detail });
const failed = (error, detail) => cause(DENIED.has(error?.code) ? ARRIVAL_DENIED : "unreadable", `${detail} (${error?.code ?? error?.message ?? error})`);
const identityOf = (stat) => (FILE_ID.test(String(stat.dev)) && FILE_ID.test(String(stat.ino)) ? `${stat.dev}:${stat.ino}` : null);

function stillThere(fsApi, bound) {
  try {
    fsApi.lstatSync(bound, { bigint: true });
    return cause("still-there", "the folder is still at its new name");
  } catch (error) {
    return error?.code === "ENOENT" ? null : cause("unreadable", `its new name cannot be read (${error?.code ?? error?.message ?? error})`);
  }
}

/**
 * A Trash folder counts only as a folder, not a link, on the device of the moved folder, whose path passes the same
 * access check as the set-aside folder: then no other account can put or swap an entry in it.
 */
async function verifiedTrash(folder, entry, { ctx, readers }) {
  let stat;
  try {
    stat = ctx.fsApi.lstatSync(folder, { bigint: true });
  } catch (error) {
    return { refused: failed(error, "a Trash folder cannot be read") };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { refused: cause("not-found", "a Trash folder is a link or not a folder") };
  const id = identityOf(stat);
  if (id === null) return { refused: cause("not-found", "a Trash folder has no file identity") };
  if (String(stat.dev) !== entry.dev) return { refused: cause("not-found", "a Trash folder is on another device") };
  const proof = {};
  const access = await accessCause(folder, ctx, readers, proof);
  if (access === null) return { id };
  return { refused: proof.failure ? failed(proof.failure, "the access rules of a Trash folder cannot be read") : cause("not-found", `a Trash folder ${access}`) };
}

/** The entries at the top of a verified Trash folder with the identity of the moved folder, while the Trash folder stays the same folder. */
function matchesIn(folder, id, { dev, ino }, fsApi) {
  let items;
  try {
    items = fsApi.readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    return { refused: failed(error, "a Trash folder cannot be listed") };
  }
  const found = items.filter((item) => {
    if (item.isFile() || item.isSymbolicLink()) return false;
    try {
      const stat = fsApi.lstatSync(path.join(folder, item.name), { bigint: true });
      return stat.isDirectory() && String(stat.dev) === dev && String(stat.ino) === ino;
    } catch {
      return false;
    }
  });
  try {
    if (identityOf(fsApi.lstatSync(folder, { bigint: true })) === id) return { found };
  } catch (error) {
    return { refused: failed(error, "a Trash folder cannot be read again") };
  }
  return { refused: cause("not-found", "a Trash folder changed while it was read") };
}

/**
 * A resolved Trash call does not prove that the folder is in the Trash. Null only when the folder left its path and
 * exactly one entry of the verified Trash folders has the device and inode of the folder: on one volume, the system
 * Trash renames the folder. Otherwise `{ code, detail }`; code "denied" means that the system refused a read, as
 * macOS can do for ~/.Trash. Node gives 64 of the 128 bits of a ReFS file ID, so on Windows only NTFS can confirm.
 */
export async function arrivalCause(entry, { ctx, readers, trashFolders }) {
  const { bound, dev, ino, proof = {} } = entry;
  if (!FILE_ID.test(dev ?? "") || !FILE_ID.test(ino ?? "")) return cause("identity", "the folder has no file identity that this check can use");
  if (ctx.platform === "win32" && proof.driveFormat !== "NTFS") return cause("identity", "only an NTFS file ID identifies a folder on Windows");
  const left = stillThere(ctx.fsApi, bound);
  if (left !== null) return left;
  if (typeof trashFolders !== "function") return cause("no-trash", "no Trash reader");
  let folders;
  try {
    folders = await trashFolders(bound, proof);
  } catch (error) {
    return cause("no-trash", `the Trash cannot be found (${error?.message ?? error})`);
  }
  if (!Array.isArray(folders)) return cause("no-trash", "the Trash reader gave no list");
  const seen = new Set();
  const found = [];
  const refusals = [];
  for (const folder of folders.filter((item) => typeof item === "string")) {
    const trash = await verifiedTrash(folder, entry, { ctx, readers });
    if (trash.refused) {
      refusals.push(trash.refused);
      continue;
    }
    if (seen.has(trash.id)) continue;
    seen.add(trash.id);
    const scan = matchesIn(folder, trash.id, entry, ctx.fsApi);
    if (scan.refused) refusals.push(scan.refused);
    else found.push(...scan.found);
  }
  if (found.length === 1) return null;
  if (found.length > 1) return cause("ambiguous", `${found.length} entries of the Trash have the identity of the folder`);
  return refusals.find((refusal) => refusal.code === ARRIVAL_DENIED) ?? cause("not-found", ["the Trash does not show the folder", ...refusals.map((refusal) => refusal.detail)].join("; "));
}

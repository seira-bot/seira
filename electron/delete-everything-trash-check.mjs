import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SID = /^S-1-\d+(-\d+)+$/;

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

function stillThere(fsApi, bound) {
  try {
    fsApi.lstatSync(bound, { bigint: true });
    return "the folder is still at its new name";
  } catch (error) {
    return error?.code === "ENOENT" ? null : `its new name cannot be read (${error?.code ?? error?.message ?? error})`;
  }
}

function holds(fsApi, folder, { dev, ino }) {
  let items;
  try {
    items = fsApi.readdirSync(folder, { withFileTypes: true });
  } catch {
    return false;
  }
  return items.some((item) => {
    if (item.isFile() || item.isSymbolicLink()) return false;
    try {
      const stat = fsApi.lstatSync(path.join(folder, item.name), { bigint: true });
      return stat.isDirectory() && String(stat.dev) === dev && String(stat.ino) === ino;
    } catch {
      return false;
    }
  });
}

/**
 * A resolved Trash call does not prove that the folder is in the Trash. Null when the folder left its path and the top
 * level of a Trash folder holds the folder with the same device and inode: on one volume, the system Trash renames the
 * folder. Otherwise the reason why the arrival cannot be confirmed. macOS can refuse to list ~/.Trash to an app.
 */
export async function arrivalCause({ bound, dev, ino, proof = {} }, trashFolders, fsApi = fs) {
  const left = stillThere(fsApi, bound);
  if (left !== null) return left;
  if (typeof trashFolders !== "function") return "no Trash reader";
  let folders;
  try {
    folders = await trashFolders(bound, proof);
  } catch (error) {
    return `the Trash cannot be found (${error?.message ?? error})`;
  }
  if (!Array.isArray(folders)) return "the Trash cannot be found";
  return folders.some((folder) => typeof folder === "string" && holds(fsApi, folder, { dev, ino })) ? null : "the Trash does not show the folder";
}

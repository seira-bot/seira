import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync } from "node:fs";
import path from "node:path";

import { trashMoved } from "../delete-everything.mjs";
import { APP, folder, realFs, sandbox, statWith } from "./delete-everything.mjs";

export const escapeMount = (point) => point.replace(/[\\ \t\n]/g, (char) => `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`);
/** Lines of /proc/self/mountinfo from [mount point, type, mount ID, major:minor, parent ID]; the ID is 20 plus the index when it is not given. */
export const typedMountTable = (...mounts) => mounts.map(([point, type, id, device = "8:1", parent = "1"], index) => `${id ?? 20 + index} ${parent} ${device} / ${escapeMount(point)} rw,relatime shared:1 - ${type} /dev/sda1 rw`).join("\n") + "\n";
/** The major:minor form of a device number that stat gives, as gnu_dev_major() and gnu_dev_minor() of glibc read it. */
export const majorMinor = (dev) => `${((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn)}:${(dev & 0xffn) | ((dev >> 12n) & ~0xffn)}`;
/** A mount table for the fake mount reader: every record gets the device of the folder that the reader opened. */
export const readerTable = (...mounts) => (device) => typedMountTable(...mounts.map(([point, type, id, , parent]) => [point, type, id, device, parent]));
export const mountTable = (...points) => typedMountTable(...["/", ...points].map((point) => [point, "ext4"]));
export const mountsAt = (...points) => points.map((point, index) => ({ id: String(index + 1), point, type: "ext4" }));
export const withMountTable = (text) => realFs({ readFileSync: (file, options) => (file === "/proc/self/mountinfo" ? text : readFileSync(file, options)) });
export const fdinfoWith = (...lines) => ["pos:\t0", "flags:\t02304000", ...lines].join("\n") + "\n";

/**
 * A fake kernel mount reader: the real device and inode of the folder, the mount ID that `idOf` gives for it, and the
 * mount table that `table` gives for the major:minor of the folder.
 */
export function mountReader(idOf = () => "1", { fdinfo = (id) => fdinfoWith(`mnt_id:\t${id}`), stat = (real) => real, table = readerTable(["/", "ext4", "1"]) } = {}) {
  const calls = [];
  const read = (dir) => {
    calls.push(dir);
    const real = stat(lstatSync(dir, { bigint: true }));
    return { dev: String(real.dev), ino: String(real.ino), fdinfo: fdinfo(idOf(dir), dir), mountinfo: table(majorMinor(real.dev), dir) };
  };
  return { calls, read };
}

export function setAside(t, prefix) {
  const box = sandbox(t, prefix);
  const aside = folder(path.join(box.home, ".deleted-abc-seira"), { "bots.json": "[]" });
  const inner = folder(path.join(aside, "inner"));
  const stat = lstatSync(aside, { bigint: true });
  const outcome = { after: "start", moved: [{ path: path.join(box.home, ".seira"), aside, kind: "data", dev: String(stat.dev), ino: String(stat.ino) }], unlinked: [], failed: [] };
  return { box, aside, inner, outcome, home: realpathSync.native(box.home) };
}

export const OWNER = 4242;

/** The real folders, with the owner and mode that the path check reads replaced: OWNER and closed to others, unless patched. */
export function chainFs(patch = {}, { onChainStat = () => {}, ...base } = {}) {
  return realFs({ ...base, lstatSync: (file, options) => {
    if (!options?.bigint) onChainStat(file);
    const stat = lstatSync(file, options);
    return options?.bigint ? stat : statWith(stat, { uid: OWNER, mode: stat.mode & ~0o022, ...patch[file] });
  } });
}

/** The fake Trash of a set-aside folder: a folder beside it. */
export const fakeTrashOf = (bound) => path.join(path.dirname(bound), ".trash");

export function moveInto(bin, folderPath) {
  mkdirSync(bin, { recursive: true, mode: 0o755 });
  const moved = path.join(bin, path.basename(folderPath));
  renameSync(folderPath, moved);
  return moved;
}

/** Runs trashMoved with a fake system Trash that renames each folder into its fake Trash, unless `move` is false. */
export async function trashWith(outcome, { onTrash = () => {}, move = true, ...options } = {}) {
  const calls = [];
  const lines = [];
  const trashItem = async (folderPath) => {
    calls.push(folderPath);
    onTrash(folderPath);
    if (move) moveInto(fakeTrashOf(folderPath), folderPath);
  };
  const result = await trashMoved(outcome, { trashItem, log: (line) => lines.push(line), uid: OWNER, platform: "linux", mounts: () => mountsAt("/"), readMount: mountReader().read, trashFolders: (bound) => [fakeTrashOf(bound)], ...options });
  return { ...result, calls, lines };
}

export function chainAbove(dir) {
  const list = [];
  for (let current = path.dirname(dir); ; current = path.dirname(current)) {
    list.push(current);
    if (path.dirname(current) === current) return list;
  }
}

export function twoAside(t) {
  const first = setAside(t);
  const second = folder(path.join(first.box.appData, ".deleted-abc-Seira"));
  const stat = lstatSync(second, { bigint: true });
  const moved = { path: path.join(first.box.appData, APP), aside: second, kind: "settings", dev: String(stat.dev), ino: String(stat.ino) };
  return { ...first, second, outcome: { ...first.outcome, moved: [...first.outcome.moved, moved] }, appData: realpathSync.native(first.box.appData) };
}

export const USER_SID = "S-1-5-21-1-2-3-1001";
export const FULL = 0x1f01ff;
/** One ACE of a raw DACL, as the Windows reader gives it: type 0 allows, type 1 denies; flags is the AceFlags byte. */
export const ace = (sid, mask, patch = {}) => ({ type: 0, sid, mask, flags: 0, callback: false, ...patch });

export function aclReader(change = () => {}, drive = { type: "Fixed", format: "NTFS" }) {
  const calls = [];
  const read = async (dirs) => {
    calls.push(dirs);
    const listed = dirs.map(() => ({ owner: USER_SID, daclPresent: true, aces: [ace("S-1-5-18", FULL), ace(USER_SID, FULL)], reparse: false }));
    change(listed, dirs);
    for (const dir of listed) if (!Object.hasOwn(dir, "count")) dir.count = dir.aces == null ? 0 : [dir.aces].flat().length;
    return drive === null ? { user: USER_SID, dirs: listed } : { user: USER_SID, dirs: listed, drive };
  };
  return { calls, read };
}

export const macListing = (dir, entries = "", marker = entries ? "+" : "") => `drwxr-xr-x${marker} 5 me  staff  160 Dec  4 10:00 ${dir}\n${entries}`;
export const volumePlist = (entries) => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n${entries}</dict>\n</plist>\n`;
export const OWNERS_ON = "\t<key>GlobalPermissionsEnabled</key>\n\t<true/>\n";
export const OWNERS_OFF = "\t<key>GlobalPermissionsEnabled</key>\n\t<false/>\n";
export const fileSystemPlist = (type, owners = OWNERS_ON) => volumePlist(`${owners}\t<key>FilesystemName</key>\n\t<string>${type.toUpperCase()}</string>\n\t<key>FilesystemType</key>\n\t<string>${type}</string>\n`);

export function macReaders({ acl = () => "", device = async () => "disk3s5\n", volume = async () => fileSystemPlist("apfs"), read } = {}) {
  const calls = [];
  const deviceCalls = [];
  const volumeCalls = [];
  const readMacAcl = async (dir) => {
    calls.push(dir);
    return read ? read(dir) : macListing(dir, acl(dir));
  };
  const readMacDevice = async (dir) => {
    deviceCalls.push(dir);
    return device(dir);
  };
  const readMacVolume = async (identifier) => {
    volumeCalls.push(identifier);
    return volume(identifier);
  };
  return { calls, deviceCalls, volumeCalls, options: { platform: "darwin", userName: "me", readMacAcl, readMacDevice, readMacVolume } };
}

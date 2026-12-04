import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { HOME_PREFIX, LEGACY_APP_NAME, LEGACY_COMPANION_FOLDER, LEGACY_HOME_PREFIX, LEGACY_MEET_FOLDER, LEGACY_OUTPUTS_FOLDER, LEGACY_PROFILES_FOLDER, MEET_FOLDER } from "./legacy-names.mjs";

export const FINISH_RESET_FLAG = "--seira-finish-reset";
export const RESET_MARKER_FILE = "seira-reset.json";

const MARKER_VERSION = 3;
const MARKER_MAX_AGE_MS = 10 * 60 * 1000;
const LEASE_WAIT_MS = 20_000;
const LEASE_POLL_MS = 250;
const RENAME_WAIT_MS = 15_000;
const RENAME_POLL_MS = 250;
const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const SIGN_OUT_TIMEOUT_MS = 5_000;
const KINDS = new Set(["data", "settings", "legacy-settings", "legacy-data", "companion", "meet", "environment"]);
const AFTER = new Set(["start", "quit"]);
const OUTPUT_FOLDERS = new Set(["seira", LEGACY_OUTPUTS_FOLDER.toLowerCase()]);
const DIGITS = /^\d+$/;
const HEX_256 = /^[0-9a-f]{64}$/;
const MOUNT_TABLE = "/proc/self/mountinfo";
const MOUNT_ESCAPE = /\\([0-7]{3})/g;
const ACL_TIMEOUT_MS = 20_000;
const LINUX_LOCAL_FILE_SYSTEMS = new Set(["ext2", "ext3", "ext4", "xfs", "btrfs", "f2fs", "tmpfs"]);
const MAC_LOCAL_FILE_SYSTEMS = new Set(["apfs", "hfs"]);
const WINDOWS_LOCAL_FILE_SYSTEMS = new Set(["NTFS", "ReFS"]);
const MAC_LISTING = /^d[-rwxsStT]{9}[@+]? /;
const MAC_ACL_ENTRY = /^\s*\d+: (user|group):(.+?)(?: inherited)? (allow|deny) ?([a-z_,]*)$/;
const MAC_CHANGE_RIGHTS = new Set(["delete", "delete_child", "add_file", "add_subdirectory", "write", "append", "writesecurity", "chown"]);
const MAC_KNOWN_RIGHTS = new Set([...MAC_CHANGE_RIGHTS, "list", "search", "readattr", "writeattr", "readextattr", "writeextattr", "readsecurity", "file_inherit", "directory_inherit", "limit_inherit", "only_inherit", "read", "execute"]);
const MAC_FILE_SYSTEM_TYPE = /<key>FilesystemType<\/key>\s*<string>([^<]*)<\/string>/g;
const MAC_OWNERS_FLAG = /<key>GlobalPermissionsEnabled<\/key>(\s*<true\/>)?/g;
const MAC_DISK_IDENTIFIER = /^disk\d+(?:s\d+)*$/;
const PATH_OPEN = "is on a path that another account can change";
const PATH_UNREADABLE = "is on a path whose access rules cannot be read";
const OTHER_DISK = "is on a disk that does not enforce its access rules on this computer";
const PATH_REPARSE = "is on a path through a junction or a mounted volume";
/** "D:", the DACL flags, then one ACE in parentheses per entry. A conditional ACE holds parentheses, so it does not match. */
const SDDL_DACL = /^D:((?:P|AI|AR|NO_ACCESS_CONTROL)*)((?:\([^()]*\))*)$/;
const WINDOWS_SIDS = {
  SYSTEM: "S-1-5-18",
  ADMINISTRATORS: "S-1-5-32-544",
  TRUSTED_INSTALLER: "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
  CREATOR_OWNER: "S-1-3-0",
  OWNER_RIGHTS: "S-1-3-4",
};
const TRUSTED_SIDS = new Set(Object.values(WINDOWS_SIDS));
const WINDOWS_CHANGE_RIGHTS = { DELETE: 0x10000, FILE_DELETE_CHILD: 0x40, WRITE_DAC: 0x40000, WRITE_OWNER: 0x80000, GENERIC_ALL: 0x10000000, GENERIC_WRITE: 0x40000000 };
const CHANGE_RIGHTS = Object.values(WINDOWS_CHANGE_RIGHTS).reduce((all, right) => all | right, 0);
const execFileAsync = promisify(execFile);

/** The only places that the reset moves: [kind, the folder they are in, name]. */
const placeNames = (appName) => [
  ["data", "home", HOME_PREFIX],
  ["environment", "home", `${HOME_PREFIX}-clean`],
  ["environment", "home", `${HOME_PREFIX}-profiles`],
  ["settings", "appData", appName],
  ["legacy-settings", "appData", LEGACY_APP_NAME],
  ["legacy-data", "home", LEGACY_HOME_PREFIX],
  ["legacy-data", "home", LEGACY_PROFILES_FOLDER],
  ["legacy-data", "home", `${LEGACY_HOME_PREFIX}-clean`],
  ["companion", "home", LEGACY_COMPANION_FOLDER],
  ["companion", "home", `${HOME_PREFIX}-companion`],
  ["meet", "home", LEGACY_MEET_FOLDER],
  ["meet", "home", MEET_FOLDER],
];

/** The default file systems of macOS (APFS) and Windows (NTFS) ignore case in names. */
function pathRules(platform) {
  const fold = platform === "win32" || platform === "darwin" ? (value) => value.toLowerCase() : (value) => value;
  const strings = (a, b) => typeof a === "string" && typeof b === "string";
  return {
    same: (a, b) => strings(a, b) && fold(a) === fold(b),
    inside: (parent, child) => strings(parent, child) && fold(child).startsWith(fold(parent.endsWith(path.sep) ? parent : parent + path.sep)),
  };
}

function present(fsApi, file) {
  try {
    fsApi.lstatSync(file);
    return true;
  } catch (error) {
    return !(error?.code === "ENOENT" || error?.code === "ENOTDIR");
  }
}

function canonical(fsApi, file) {
  try {
    return (fsApi.realpathSync?.native ?? fs.realpathSync.native)(file);
  } catch {
    return null;
  }
}

function readLink(fsApi, link) {
  try {
    return (fsApi.readlinkSync ?? fs.readlinkSync)(link);
  } catch {
    return null;
  }
}

const diskChecks = ({ fsApi = fs, platform = process.platform, mounts }) => ({ ...pathRules(platform), fsApi, platform, mounts: mounts ?? (() => readMountTable(fsApi)) });

function context({ home, appData, appName, protect = [], fsApi = fs, platform = process.platform, mounts }) {
  const rules = pathRules(platform);
  const unique = (list) => list.filter((value, index) => typeof value === "string" && list.findIndex((other) => rules.same(other, value)) === index);
  const roots = { home: path.resolve(home), appData: path.resolve(appData) };
  const real = { home: canonical(fsApi, roots.home), appData: canonical(fsApi, roots.appData) };
  return {
    ...diskChecks({ fsApi, platform, mounts }),
    homes: unique([roots.home, real.home]),
    dataRoots: unique([roots.appData, real.appData]),
    protect: unique(protect.filter((entry) => typeof entry === "string" && entry).flatMap((entry) => [path.resolve(entry), canonical(fsApi, entry)])),
    places: placeNames(appName).map(([kind, root, name]) => ({ kind, path: path.join(roots[root], name), canonical: real[root] === null ? null : path.join(real[root], name) })),
  };
}

const contextOf = (options) => (options.places ? options : context(options));
const realOf = (ctx, target) => (target.canonical === undefined ? canonical(ctx.fsApi, target.path) : target.canonical);

/**
 * True when the target is one of the places Seira itself uses. A link counts by its path. A folder counts only when its
 * canonical path is that place under the canonical home or app data folder.
 */
export function isDefaultTarget(target, options) {
  const ctx = contextOf(options);
  if (!target || typeof target.path !== "string") return false;
  const place = ctx.places.find((entry) => entry.kind === target.kind && ctx.same(entry.path, target.path));
  if (!place) return false;
  return target.link === true || ctx.same(realOf(ctx, target), place.canonical);
}

/** True when the folder is somewhere that the reset must never move, whatever its kind. */
function structureRefused(folder, ctx) {
  if (!path.isAbsolute(folder) || path.resolve(folder) !== folder) return true;
  if (path.parse(folder).root === folder) return true;
  for (const root of [...ctx.homes, ...ctx.dataRoots, ...ctx.protect]) if (ctx.same(folder, root) || ctx.inside(folder, root)) return true;
  const name = path.basename(folder).toLowerCase();
  if (name === "documents" || name.endsWith("-work")) return true;
  return path.basename(path.dirname(folder)).toLowerCase() === "documents" && OUTPUT_FOLDERS.has(name);
}

/** Why a target may not be moved: "kind", "structure" (where it is), "place" (not one of Seira's own places), or null. */
function targetRefusal(target, options) {
  const ctx = contextOf(options);
  if (!target || typeof target.path !== "string" || !KINDS.has(target.kind)) return "kind";
  if (structureRefused(target.path, ctx)) return "structure";
  if (target.link) return isDefaultTarget(target, ctx) ? null : "place";
  const real = realOf(ctx, target);
  if (typeof real === "string" && structureRefused(real, ctx)) return "structure";
  return isDefaultTarget({ ...target, canonical: real }, ctx) ? null : "place";
}

/** Every rule a folder must pass before the reset moves it. */
export const targetAllowed = (target, options) => targetRefusal(target, options) === null;

function describeTarget(fsApi, folder, kind) {
  let stat;
  try {
    stat = fsApi.lstatSync(folder, { bigint: true });
  } catch {
    return null;
  }
  const link = stat.isSymbolicLink();
  if (!link && !stat.isDirectory()) return null;
  const identity = { path: folder, kind, link, dev: String(stat.dev), ino: String(stat.ino) };
  return link ? { ...identity, canonical: null, linkTarget: readLink(fsApi, folder) } : { ...identity, canonical: canonical(fsApi, folder) };
}

const overlaps = (a, b, ctx) => ctx.same(a.canonical, b.canonical) || ctx.inside(a.canonical, b.canonical) || ctx.inside(b.canonical, a.canonical);

/**
 * The folders that the reset moves, in order, and the full path of every other folder that it leaves on this computer.
 * A folder that a moved folder holds, by its canonical path, goes with that folder and is not in the second list.
 */
export function resetTargets({ home, appData, userData, appName, dataDir, environments = [], protect = [], fsApi = fs, platform = process.platform }) {
  const ctx = context({ home, appData, appName, protect, fsApi, platform });
  const homeFolder = path.resolve(home);
  const data = path.resolve(dataDir);
  const found = [];
  const add = (folder, kind) => {
    if (typeof folder !== "string" || !path.isAbsolute(folder)) return;
    const resolved = path.resolve(folder);
    if (found.some((entry) => ctx.same(entry.target.path, resolved))) return;
    const target = describeTarget(fsApi, resolved, kind);
    if (target) found.push({ target, real: target.link ? canonical(fsApi, resolved) : target.canonical, allowed: targetRefusal(target, ctx) === null });
  };
  add(data, "data");
  add(`${data}-clean`, "environment");
  add(`${data}-profiles`, "environment");
  add(userData, "settings");
  add(path.join(appData, appName), "settings");
  add(path.join(appData, LEGACY_APP_NAME), "legacy-settings");
  add(path.join(homeFolder, LEGACY_HOME_PREFIX), "legacy-data");
  add(path.join(homeFolder, LEGACY_PROFILES_FOLDER), "legacy-data");
  add(path.join(homeFolder, `${LEGACY_HOME_PREFIX}-clean`), "legacy-data");
  add(path.join(homeFolder, LEGACY_COMPANION_FOLDER), "companion");
  add(path.join(homeFolder, `${HOME_PREFIX}-companion`), "companion");
  add(path.join(homeFolder, LEGACY_MEET_FOLDER), "meet");
  add(path.join(homeFolder, MEET_FOLDER), "meet");
  for (const environment of environments) if (environment?.kind === "local" && typeof environment.dataDir === "string") add(environment.dataDir, "environment");
  const folders = found.filter((entry) => entry.allowed && !entry.target.link);
  const moving = found.filter((entry) => entry.allowed && (entry.target.link || !folders.some((other) => other !== entry && overlaps(entry.target, other.target, ctx))));
  const taken = (entry) => moving.some(({ target }) => !target.link && (ctx.same(target.canonical, entry.real) || ctx.inside(target.canonical, entry.real)));
  return {
    targets: moving.map((entry) => entry.target),
    unverified: found.filter((entry) => !moving.includes(entry) && !taken(entry)).map((entry) => entry.target.path),
  };
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** A one-time token for the relaunch arguments. Only its hash goes into the marker, so the marker alone cannot start a reset. */
export function createResetToken() {
  const token = randomBytes(32).toString("hex");
  return { token, tokenHash: sha256(token) };
}

export const finishResetArg = (token) => `${FINISH_RESET_FLAG}=${token}`;
const isFinishArg = (arg) => arg === FINISH_RESET_FLAG || (typeof arg === "string" && arg.startsWith(`${FINISH_RESET_FLAG}=`));

function finishToken(argv) {
  const value = argv.filter((arg) => typeof arg === "string" && arg.startsWith(`${FINISH_RESET_FLAG}=`)).at(-1);
  return value ? value.slice(FINISH_RESET_FLAG.length + 1) || null : null;
}

function tokenMatches(token, tokenHash) {
  if (!HEX_256.test(token) || !HEX_256.test(tokenHash)) return false;
  return timingSafeEqual(Buffer.from(sha256(token), "hex"), Buffer.from(tokenHash, "hex"));
}

export function writeResetMarker(file, { targets, after, tokenHash, now = Date.now(), fsApi = fs }) {
  if (typeof tokenHash !== "string" || !HEX_256.test(tokenHash)) throw new Error("the reset marker needs a token hash");
  fsApi.mkdirSync(path.dirname(file), { recursive: true });
  const pending = `${file}.${process.pid}.tmp`;
  fsApi.writeFileSync(pending, `${JSON.stringify({ version: MARKER_VERSION, createdAt: now, after, tokenHash, targets })}\n`, { mode: 0o600 });
  fsApi.renameSync(pending, file);
}

function markerTarget(target) {
  if (!target || typeof target !== "object" || typeof target.path !== "string" || typeof target.link !== "boolean") return null;
  if (typeof target.dev !== "string" || typeof target.ino !== "string" || !DIGITS.test(target.dev) || !DIGITS.test(target.ino)) return null;
  const identity = { path: target.path, kind: target.kind, link: target.link, dev: target.dev, ino: target.ino };
  if (target.link) return { ...identity, canonical: null, linkTarget: typeof target.linkTarget === "string" ? target.linkTarget : null };
  return typeof target.canonical === "string" && path.isAbsolute(target.canonical) ? { ...identity, canonical: target.canonical } : null;
}

/**
 * The marker's content, or null when the file is absent, unreadable, old, from another version, or names a folder that
 * fails the guard or overlaps another folder. Each folder is checked again, on the live disk, at each move attempt.
 */
export function readResetMarker(file, options) {
  let text;
  try {
    text = (options.fsApi ?? fs).readFileSync(file, "utf8");
  } catch {
    return null;
  }
  return parseResetMarker(text, options);
}

function parseResetMarker(text, { now = Date.now(), home, appData, appName, protect = [], fsApi = fs, platform = process.platform }) {
  let marker;
  try {
    marker = JSON.parse(text);
  } catch {
    return null;
  }
  if (!marker || typeof marker !== "object" || marker.version !== MARKER_VERSION || !AFTER.has(marker.after)) return null;
  if (!Number.isFinite(marker.createdAt) || typeof marker.tokenHash !== "string" || !HEX_256.test(marker.tokenHash)) return null;
  const age = now - marker.createdAt;
  if (age < 0 || age > MARKER_MAX_AGE_MS) return null;
  if (!Array.isArray(marker.targets) || marker.targets.length === 0) return null;
  const targets = marker.targets.map(markerTarget);
  if (targets.includes(null)) return null;
  const ctx = context({ home, appData, appName, protect, fsApi, platform });
  if (!targets.every((target) => targetRefusal(target, ctx) === null)) return null;
  const folders = targets.filter((target) => !target.link);
  if (folders.some((target, index) => folders.some((other, at) => at !== index && overlaps(target, other, ctx)))) return null;
  return { targets, after: marker.after, tokenHash: marker.tokenHash };
}

const UNTRUSTED = { state: "untrusted" };

/**
 * A marker that a link redirects, that another account owns, or that others can change would let them choose what moves.
 * The text comes from the same open file that passed these checks.
 */
function readTrustedMarker(fsApi, file, { platform, uid }) {
  let named;
  try {
    named = fsApi.lstatSync(file, { bigint: true });
  } catch (error) {
    return error?.code === "ENOENT" ? { state: "missing" } : UNTRUSTED;
  }
  if (!named.isFile()) return UNTRUSTED;
  let fd;
  try {
    fd = fsApi.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return UNTRUSTED;
  }
  try {
    const opened = fsApi.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || String(opened.dev) !== String(named.dev) || String(opened.ino) !== String(named.ino)) return UNTRUSTED;
    if (platform !== "win32" && (Number(opened.uid) !== uid || (Number(opened.mode) & 0o022) !== 0)) return UNTRUSTED;
    return { state: "trusted", text: fsApi.readFileSync(fd, "utf8") };
  } catch {
    return UNTRUSTED;
  } finally {
    try { fsApi.closeSync(fd); } catch {}
  }
}

function withTimeout(task, ms) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); });
  return Promise.race([Promise.resolve().then(task), limit]).finally(() => clearTimeout(timer));
}

/**
 * The running app's part. Nothing changes until the person has confirmed every dialog. Sign-outs are best effort.
 * `leave` lists the full path of each folder that the reset leaves on this computer.
 */
export async function startDeleteEverything({ dialog, t, leave = [], signOut = [], openAtLoginOff, writeMarker, relaunch, quit, log = () => {}, timeoutMs = SIGN_OUT_TIMEOUT_MS }) {
  const first = await dialog.showMessageBox({
    type: "warning",
    buttons: [t("native.dialog.deleteEverything.restart"), t("native.dialog.deleteEverything.quit"), t("native.common.cancel")],
    defaultId: 2,
    cancelId: 2,
    noLink: true,
    message: t("native.dialog.deleteEverything.title"),
    detail: t("native.dialog.deleteEverything.detail"),
  });
  if (first.response !== 0 && first.response !== 1) return "cancelled";
  const after = first.response === 0 ? "start" : "quit";
  if (leave.length > 0) {
    const second = await dialog.showMessageBox({
      type: "warning",
      buttons: [t("native.dialog.deleteEverythingOther.button"), t("native.common.cancel")],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      message: t("native.dialog.deleteEverythingOther.title"),
      detail: t("native.dialog.deleteEverythingOther.leave", { paths: leave.join("\n") }),
    });
    if (second.response !== 0) return "cancelled";
  }
  await Promise.all(signOut.map((out) => withTimeout(out, timeoutMs).catch((error) => log(`delete everything: sign-out skipped (${error?.message ?? error})`))));
  try {
    openAtLoginOff();
  } catch (error) {
    log(`delete everything: open at login stays as it is (${error?.message ?? error})`);
  }
  const { token, tokenHash } = createResetToken();
  writeMarker({ after, tokenHash });
  relaunch(after, token);
  quit();
  return "started";
}

let lastOutcome = null;
/** What the start of this process did, for the code that runs after the app is ready. */
export const resetOutcome = () => lastOutcome;

function aside(fsApi, folder, stamp) {
  const base = `.deleted-${stamp}-${path.basename(folder).replace(/^\./, "")}`;
  for (let attempt = 0; ; attempt += 1) {
    const candidate = path.join(path.dirname(folder), attempt === 0 ? base : `${base}-${attempt}`);
    if (!present(fsApi, candidate)) return candidate;
  }
}

function removeLink(fsApi, link) {
  try {
    fsApi.unlinkSync(link);
  } catch (error) {
    // A Windows junction refuses unlink.
    if (error?.code !== "EPERM" && error?.code !== "EISDIR") throw error;
    fsApi.rmdirSync(link);
  }
}

function renamed(fsApi, from, to) {
  try {
    fsApi.renameSync(from, to);
    return true;
  } catch {
    return false;
  }
}

/** Checks one marker target against the live disk just before a move attempt. Returns a failure code, "gone", or null when it may go. */
function recheck(target, ctx) {
  let stat;
  try {
    stat = ctx.fsApi.lstatSync(target.path, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return "gone";
    return error?.code ?? "ERROR";
  }
  if (String(stat.dev) !== target.dev || String(stat.ino) !== target.ino) return "CHANGED";
  if (target.link) return stat.isSymbolicLink() ? null : "CHANGED";
  if (stat.isSymbolicLink() || !stat.isDirectory()) return "CHANGED";
  const live = canonical(ctx.fsApi, target.path);
  if (live === null || !ctx.same(live, target.canonical)) return "CHANGED";
  return targetRefusal({ ...target, canonical: live }, ctx) === null ? null : "CHANGED";
}

/** Why the folder at `file` is not the folder with this device and inode, or null when it is. */
function identityCause(fsApi, file, { dev, ino }) {
  let stat;
  try {
    stat = fsApi.lstatSync(file, { bigint: true });
  } catch (error) {
    return error?.code === "ENOENT" ? "missing" : (error?.code ?? "unreadable");
  }
  if (stat.isSymbolicLink()) return "link";
  if (!stat.isDirectory()) return "not a folder";
  return String(stat.dev) === dev && String(stat.ino) === ino ? null : "another folder";
}

/**
 * Field 5 of each line of the Linux mount table is a mount point, with space, tab, newline and backslash as octal
 * escapes. The field after the "-" separator is the file system type.
 */
function readMountTable(fsApi) {
  const lines = (fsApi.readFileSync ?? fs.readFileSync)(MOUNT_TABLE, "utf8").split("\n").filter(Boolean);
  return lines.map((line) => {
    const fields = line.split(" ");
    const separator = fields.indexOf("-");
    if (separator < 6 || fields.length < separator + 4 || !fields[4].startsWith("/")) throw new Error("the mount table has an unknown format");
    return { point: fields[4].replace(MOUNT_ESCAPE, (_, code) => String.fromCharCode(Number.parseInt(code, 8))), type: fields[separator + 1] };
  });
}

const mountEntry = (mount) => typeof mount?.point === "string" && typeof mount.type === "string";

/** True when the mount table names the folder or a folder in it, or when the table cannot be read. */
function mountedAt(real, ctx) {
  let table;
  try {
    table = ctx.mounts();
  } catch {
    return true;
  }
  return !Array.isArray(table) || table.length === 0 || table.some((mount) => !mountEntry(mount) || ctx.same(mount.point, real) || ctx.inside(real, mount.point));
}

/**
 * The mount that holds a path: the longest mount point at or above it. A later line at the same mount point is mounted
 * over the earlier one.
 */
function mountHolding(table, file, ctx) {
  if (!Array.isArray(table) || !table.every(mountEntry)) return null;
  let holder = null;
  for (const mount of table) {
    if ((ctx.same(mount.point, file) || ctx.inside(mount.point, file)) && (holder === null || mount.point.length >= holder.point.length)) holder = mount;
  }
  return holder;
}

function otherDeviceInside(folder, dev, fsApi) {
  const pending = [folder];
  while (pending.length > 0) {
    const dir = pending.pop();
    for (const entry of fsApi.readdirSync(dir, { withFileTypes: true })) {
      // libuv 1.x lists a Windows volume mount point as a link, and its lstat gives the root folder of that volume.
      if (entry.isFile()) continue;
      const child = path.join(dir, entry.name);
      const stat = fsApi.lstatSync(child, { bigint: true });
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      if (String(stat.dev) !== dev) return true;
      pending.push(child);
    }
  }
  return false;
}

/**
 * "MOUNT" when another file system is mounted at the folder or in it; a move would cross that boundary. macOS and
 * Windows give each mounted volume its own device number. A Linux bind mount keeps the device number of its file
 * system, so on Linux the mount table must also be free of the folder.
 */
function mountRefusal({ path: folder, canonical: real, dev }, ctx) {
  try {
    if (String(ctx.fsApi.lstatSync(path.dirname(real), { bigint: true }).dev) !== dev) return "MOUNT";
    if (ctx.platform === "linux" && mountedAt(real, ctx)) return "MOUNT";
    return otherDeviceInside(folder, dev, ctx.fsApi) ? "MOUNT" : null;
  } catch (error) {
    return error?.code ?? "ERROR";
  }
}

/** Renames one folder aside. Every attempt checks the folder and its mounts again, and the folder at the new name must be the same folder. */
async function moveAside(target, { ctx, stamp, deadline, now, sleep }) {
  const { fsApi } = ctx;
  for (;;) {
    const verdict = recheck(target, ctx);
    if (verdict === "gone") return { gone: true };
    if (verdict !== null) return { code: verdict };
    const mount = mountRefusal(target, ctx);
    if (mount !== null) return { code: mount };
    const destination = aside(fsApi, target.path, stamp);
    try {
      fsApi.renameSync(target.path, destination);
    } catch (error) {
      if (!RENAME_RETRY_CODES.has(error?.code) || now() >= deadline) return { code: error?.code ?? "ERROR" };
      await sleep(RENAME_POLL_MS);
      continue;
    }
    if (identityCause(fsApi, destination, target) === null) return { aside: destination };
    if (!present(fsApi, target.path) && renamed(fsApi, destination, target.path)) return { code: "CHANGED" };
    return { code: "CHANGED", aside: destination };
  }
}

function invalidStart(log, cause) {
  log(`reset: ${cause}; nothing is moved`);
  lastOutcome = { after: "start", reason: "invalid", moved: [], unlinked: [], failed: [] };
  return lastOutcome;
}

/**
 * The new process's part. Returns null, and changes nothing, unless the app is packaged and the finish flag carries a
 * token. A token with a marker that is not valid for it changes nothing and starts the app as usual with reason "invalid".
 * A token without a marker returns null: Electron's app.relaunch() without args repeats the first arguments, so a later
 * restart can carry a token that a finished reset used.
 * The marker is deleted first, so two processes never both act on it.
 */
export async function finishReset({ argv, packaged, markerFile, home, appData, appName, protect = [], fsApi = fs, platform = process.platform, uid = process.getuid?.(), mounts, leaseHeld = () => false, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now, log = () => {} }) {
  if (packaged !== true) return null;
  const token = finishToken(argv);
  if (token === null) return null;
  const read = readTrustedMarker(fsApi, markerFile, { platform, uid });
  if (read.state === "missing") {
    log("reset: the finish token came without a marker; nothing is moved");
    return null;
  }
  const marker = read.state === "trusted" ? parseResetMarker(read.text, { now: now(), home, appData, appName, protect, fsApi, platform }) : null;
  if (!marker || !tokenMatches(token, marker.tokenHash)) return invalidStart(log, "the finish token came without a valid marker");
  try {
    fsApi.unlinkSync(markerFile);
  } catch (error) {
    return error?.code === "ENOENT" ? null : invalidStart(log, "the marker could not be claimed");
  }
  const outcome = { after: marker.after, moved: [], unlinked: [], failed: [] };
  lastOutcome = outcome;

  const leased = marker.targets.filter((target) => target.kind === "data" || target.kind === "environment");
  const leaseDeadline = now() + LEASE_WAIT_MS;
  while (leased.some((target) => present(fsApi, target.path) && leaseHeld(target.path))) {
    if (now() >= leaseDeadline) {
      outcome.reason = "busy";
      log("reset: an earlier server still holds a data folder; nothing is moved");
      return outcome;
    }
    await sleep(LEASE_POLL_MS);
  }

  const ctx = context({ home, appData, appName, protect, fsApi, platform, mounts });
  const stamp = now().toString(36);
  const deadline = now() + RENAME_WAIT_MS;
  const fail = (target, code, extra = {}) => {
    outcome.failed.push({ path: target.path, code, ...extra });
    log(`reset: a folder was left alone (${code})`);
  };
  for (const target of marker.targets) {
    const verdict = recheck(target, ctx);
    if (verdict === "gone") continue;
    if (verdict !== null) {
      fail(target, verdict);
      continue;
    }
    if (target.link) {
      try {
        removeLink(fsApi, target.path);
        outcome.unlinked.push({ path: target.path, target: target.linkTarget === null ? null : path.resolve(path.dirname(target.path), target.linkTarget) });
      } catch (error) {
        fail(target, error?.code ?? "ERROR");
      }
      continue;
    }
    const result = await moveAside(target, { ctx, stamp, deadline, now, sleep });
    if (result.gone) continue;
    if (result.code) fail(target, result.code, result.aside ? { aside: result.aside } : {});
    else outcome.moved.push({ path: target.path, aside: result.aside, kind: target.kind, dev: target.dev, ino: target.ino });
  }
  return outcome;
}

const ACL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$sid = [Security.Principal.SecurityIdentifier]",
  "$paths = @($env:RESET_ACL_DIRS.Split([char]10) | Where-Object { $_ })",
  "$dirs = @($paths | ForEach-Object {",
  "  $dir = $_",
  "  $acl = [IO.Directory]::GetAccessControl($dir)",
  "  $rules = @($acl.GetAccessRules($true, $true, $sid) | ForEach-Object {",
  "    [ordered]@{ sid = $_.IdentityReference.Value; allow = $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow; rights = [int64]$_.FileSystemRights.value__; inheritOnly = (([int]$_.PropagationFlags) -band 2) -ne 0 }",
  "  })",
  "  $reparse = (([int][IO.File]::GetAttributes($dir)) -band 0x400) -ne 0",
  "  [ordered]@{ owner = $acl.GetOwner($sid).Value; rules = $rules; sddl = $acl.GetSecurityDescriptorSddlForm('Access'); reparse = $reparse }",
  "})",
  "$disk = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($paths[-1]))",
  "$drive = [ordered]@{ type = [string]$disk.DriveType; format = $disk.DriveFormat }",
  "$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  "[Console]::Out.Write((ConvertTo-Json -InputObject ([ordered]@{ user = $user; dirs = $dirs; drive = $drive }) -Depth 6 -Compress))",
].join("\n");

/**
 * The owner, access rules, DACL and reparse point flag of each folder, and the type and file system of the drive, from
 * Windows PowerShell 5.1, which every supported Windows has. .NET Framework refuses a UNC root as a drive, so the read fails.
 */
async function readWindowsAcl(dirs) {
  const powershell = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const { stdout } = await execFileAsync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ACL_SCRIPT, "utf16le").toString("base64")], {
    env: { ...process.env, RESET_ACL_DIRS: dirs.join("\n") },
    windowsHide: true,
    timeout: ACL_TIMEOUT_MS,
  });
  return JSON.parse(stdout);
}

/** ConvertTo-Json writes an array of one item as that item. */
const listOf = (value) => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]);
const aclRule = (rule) => typeof rule?.sid === "string" && typeof rule.allow === "boolean" && Number.isSafeInteger(rule.rights) && typeof rule.inheritOnly === "boolean";

/**
 * GetAccessRules leaves out a conditional (callback) ACE and an ACE that it cannot read, so the DACL itself must hold
 * only allow and deny ACEs, one for each rule. A NULL DACL gives every account full access.
 */
function daclComplete(sddl, rules) {
  const dacl = typeof sddl === "string" ? SDDL_DACL.exec(sddl) : null;
  if (dacl === null || dacl[1].includes("NO_ACCESS_CONTROL")) return false;
  const aces = [...dacl[2].matchAll(/\(([^()]*)\)/g)].map((ace) => ace[1].split(";"));
  return aces.length === rules.length && aces.every((fields) => fields.length === 6 && (fields[0] === "A" || fields[0] === "D"));
}

function aclTable(acl, dirs) {
  const listed = listOf(acl?.dirs);
  if (typeof acl?.user !== "string" || listed.length !== dirs.length) return null;
  const table = new Map();
  for (const [index, dir] of listed.entries()) {
    const rules = listOf(dir?.rules);
    if (typeof dir?.owner !== "string" || dir.owner === "" || !rules.every(aclRule) || !daclComplete(dir.sddl, rules) || typeof dir.reparse !== "boolean") return null;
    table.set(dirs[index], { owner: dir.owner, rules, reparse: dir.reparse });
  }
  return { user: acl.user, dirs: table, drive: acl.drive };
}

function aclOpen(dir, user) {
  const trusted = (sid) => sid === user || TRUSTED_SIDS.has(sid);
  return !dir || !trusted(dir.owner) || dir.rules.some((rule) => rule.allow && !rule.inheritOnly && !trusted(rule.sid) && (rule.rights & CHANGE_RIGHTS) !== 0);
}

/** The parent folder of the set-aside folder, then each folder above it up to the root. */
function chainOf(bound) {
  const dirs = [];
  for (let dir = path.dirname(bound); ; dir = path.dirname(dir)) {
    dirs.push(dir);
    if (path.dirname(dir) === dir) return dirs;
  }
}

/** Every folder whose access rules decide who can change the path: the chain up to the root, then the set-aside folder. */
const fullPath = (bound) => [...chainOf(bound), bound];

/**
 * A network, removable, FAT or exFAT drive has no access rules that this computer enforces. A volume mounted in a folder
 * and a junction are both reparse points. The path is canonical, so with no reparse point below the drive root, every
 * folder is on the drive whose type and file system the check read.
 */
async function windowsAccessCause(bound, { readAcl }) {
  const dirs = fullPath(bound);
  const acl = aclTable(await readAcl(dirs), dirs);
  if (acl === null) return PATH_UNREADABLE;
  if (acl.drive?.type !== "Fixed" || !WINDOWS_LOCAL_FILE_SYSTEMS.has(acl.drive?.format)) return OTHER_DISK;
  if (dirs.some((dir) => path.dirname(dir) !== dir && acl.dirs.get(dir).reparse)) return PATH_REPARSE;
  return dirs.some((dir) => aclOpen(acl.dirs.get(dir), acl.user)) ? PATH_OPEN : null;
}

/**
 * Linux POSIX ACLs need no read of their own: with an extended ACL, the group bits of st_mode are the ACL mask, and the
 * mask caps every named user and group entry.
 */
function posixPathOpen(bound, fsApi, uid) {
  const trusted = (stat) => {
    const owner = typeof stat.uid === "bigint" ? Number(stat.uid) : stat.uid;
    if (!Number.isSafeInteger(owner) || owner < 0) throw new Error("a folder on the path has no readable owner");
    return owner === uid || owner === 0;
  };
  const own = fsApi.lstatSync(bound);
  if (own.isSymbolicLink() || !own.isDirectory() || !trusted(own)) return true;
  return chainOf(bound).some((dir, index, dirs) => {
    const stat = fsApi.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory() || !trusted(stat)) return true;
    const mode = Number(stat.mode);
    if ((mode & 0o022) === 0) return false;
    return (mode & 0o1000) === 0 || !trusted(fsApi.lstatSync(index === 0 ? bound : dirs[index - 1]));
  });
}

/** The name of the device that holds a folder, such as disk3s5. */
async function macDeviceName(dir) {
  const { stdout } = await execFileAsync("/usr/bin/stat", ["-f", "%Sd", "--", dir], { timeout: ACL_TIMEOUT_MS });
  return stdout;
}

/** `diskutil info` takes a disk identifier, a device node, a mount point or a UUID, not any folder. */
async function macVolumeInfo(identifier) {
  const { stdout } = await execFileAsync("/usr/sbin/diskutil", ["info", "-plist", identifier], { timeout: ACL_TIMEOUT_MS });
  return stdout;
}

/** macOS enforces owners and permissions on a volume only while "Ignore ownership on this volume" is off. */
function macVolumeEnforces(plist) {
  if (typeof plist !== "string" || !plist.includes("<plist")) return false;
  const types = [...plist.matchAll(MAC_FILE_SYSTEM_TYPE)];
  const owners = [...plist.matchAll(MAC_OWNERS_FLAG)];
  return types.length === 1 && MAC_LOCAL_FILE_SYSTEMS.has(types[0][1]) && owners.length === 1 && owners[0][1] !== undefined;
}

/** One read for each device among the folders. */
async function macFileSystemsLocal(dirs, fsApi, { readMacDevice, readMacVolume }) {
  const byDevice = new Map();
  for (const dir of dirs) {
    const dev = String(fsApi.lstatSync(dir).dev);
    if (!byDevice.has(dev)) byDevice.set(dev, dir);
  }
  for (const dir of byDevice.values()) {
    const name = await readMacDevice(dir);
    const identifier = typeof name === "string" ? name.trim() : "";
    if (!MAC_DISK_IDENTIFIER.test(identifier)) return false;
    if (!macVolumeEnforces(await readMacVolume(identifier))) return false;
  }
  return true;
}

/**
 * `ls -lde` on macOS writes the line of the folder, then one line per ACL entry: "<index>: <user|group>:<name>
 * [inherited] <allow|deny> <rights and flags>". Null when the text has another form or a right that this check does not know.
 */
function macAclEntries(text) {
  if (typeof text !== "string") return null;
  const [listing, ...lines] = text.split("\n").filter((line) => line !== "");
  if (!MAC_LISTING.test(listing ?? "")) return null;
  const entries = [];
  for (const line of lines) {
    const match = MAC_ACL_ENTRY.exec(line);
    if (!match) return null;
    const rights = match[4].split(",").filter(Boolean);
    if (!rights.every((right) => MAC_KNOWN_RIGHTS.has(right))) return null;
    entries.push({ principal: `${match[1]}:${match[2]}`, allow: match[3] === "allow", rights });
  }
  return entries;
}

/** Any warning fails the read: `ls` may leave out an ACL that it cannot read. */
async function macFolderAcl(dir) {
  const { stdout, stderr } = await execFileAsync("/bin/ls", ["-lde", "--", dir], { timeout: ACL_TIMEOUT_MS });
  if (stderr) throw new Error(stderr.trim());
  return stdout;
}

/** macOS ACLs grant rights that the mode bits do not show. */
async function macAclCause(dirs, { readMacAcl, userName }) {
  const trusted = new Set(["user:root", "group:wheel", "group:admin", ...(userName ? [`user:${userName}`] : [])]);
  const changes = (entry) => entry.allow && !entry.rights.includes("only_inherit") && !trusted.has(entry.principal) && entry.rights.some((right) => MAC_CHANGE_RIGHTS.has(right));
  for (const dir of dirs) {
    const entries = macAclEntries(await readMacAcl(dir));
    if (entries === null) return PATH_UNREADABLE;
    if (entries.some(changes)) return PATH_OPEN;
  }
  return null;
}

async function posixAccessCause(bound, ctx, { uid, readMacAcl, readMacDevice, readMacVolume, userName }) {
  if (posixPathOpen(bound, ctx.fsApi, uid)) return PATH_OPEN;
  const dirs = fullPath(bound);
  if (ctx.platform === "darwin") {
    if (!(await macFileSystemsLocal(dirs, ctx.fsApi, { readMacDevice, readMacVolume }))) return OTHER_DISK;
    return macAclCause(dirs, { readMacAcl, userName });
  }
  if (ctx.platform !== "linux") return OTHER_DISK;
  const table = ctx.mounts();
  return dirs.every((dir) => LINUX_LOCAL_FILE_SYSTEMS.has(mountHolding(table, dir, ctx)?.type)) ? null : OTHER_DISK;
}

/**
 * The Trash takes a path, not an open folder. The path stays bound to the checked folder only while no other account
 * can rename or replace an entry on it. Right before each Trash, this check proves two things for each folder from the
 * root down to that folder:
 * - it reads the owner and all access rules, and an owner or rule that it cannot read keeps the folder aside;
 * - the volume enforces those rules: on Linux the mount table gives ext2, ext3, ext4, xfs, btrfs, f2fs or tmpfs; on macOS
 *   diskutil gives APFS or HFS+ with owners enabled; on Windows the drive is a fixed NTFS or ReFS drive, with no
 *   junction or mounted volume below its root.
 * Known open risk: the check trusts every account with root or administrator rights, and on Windows every account with
 * a privilege that skips access rules, such as the backup and restore privileges.
 */
async function accessCause(bound, ctx, readers) {
  try {
    return ctx.platform === "win32" ? await windowsAccessCause(bound, readers) : await posixAccessCause(bound, ctx, readers);
  } catch (error) {
    readers.log(`reset: the folder permissions cannot be read (${error?.message ?? error})`);
    return PATH_UNREADABLE;
  }
}

/** The set-aside folder under the canonical path of its parent, so that no link on the way redirects the Trash. */
function boundPath(fsApi, aside) {
  const parent = canonical(fsApi, path.dirname(aside));
  return parent === null ? null : path.join(parent, path.basename(aside));
}

async function keepCause(entry, ctx, readers) {
  const { bound } = entry;
  if (bound === null) return "has no readable parent folder";
  const identity = () => {
    const cause = identityCause(ctx.fsApi, bound, entry);
    return cause === null ? null : `is not the one that was moved (${cause})`;
  };
  const mount = () => {
    const code = mountRefusal({ path: bound, canonical: bound, dev: entry.dev }, ctx);
    return code === null ? null : `holds or is another file system (${code})`;
  };
  for (const check of [identity, () => accessCause(bound, ctx, readers), identity, mount]) {
    const cause = await check();
    if (cause !== null) return cause;
  }
  return null;
}

/** Security invariant: the Trash call follows this check with no await between them. */
function changedCause(fsApi, entry) {
  const cause = identityCause(fsApi, entry.bound, entry);
  return cause === null ? null : `changed after its access and mount checks (${cause})`;
}

function currentUserName() {
  try {
    return os.userInfo().username;
  } catch {
    return null;
  }
}

/**
 * Moves each folder that finishReset set aside to the system Trash. A folder stays under its new name when the Trash
 * refuses it, when it is not the folder that was moved, when a file system is mounted in it, or when the access rules
 * of its path do not prove that no other account can change that path.
 */
export async function trashMoved(outcome, { trashItem, log = () => {}, fsApi = fs, platform = process.platform, uid = process.getuid?.(), mounts, readAcl = readWindowsAcl, readMacAcl = macFolderAcl, readMacDevice = macDeviceName, readMacVolume = macVolumeInfo, userName = currentUserName() }) {
  const result = { trashed: [], keptAside: [] };
  const ctx = diskChecks({ fsApi, platform, mounts });
  const readers = { uid, readAcl, readMacAcl, readMacDevice, readMacVolume, userName, log };
  for (const moved of outcome?.moved ?? []) {
    const entry = { ...moved, bound: boundPath(fsApi, moved.aside) };
    const cause = (await keepCause(entry, ctx, readers)) ?? changedCause(fsApi, entry);
    if (cause !== null) {
      result.keptAside.push({ path: entry.path, aside: entry.aside });
      log(`reset: a set-aside folder ${cause}; it stays where it is`);
      continue;
    }
    try {
      await trashItem(entry.bound);
      result.trashed.push(entry.bound);
    } catch (error) {
      result.keptAside.push({ path: entry.path, aside: entry.aside });
      log(`reset: the Trash refused a folder (${error?.message ?? error}); it stays where it is`);
    }
  }
  return result;
}

/** True when the lease check cannot say that a data folder is free: a failed check counts as held. */
export function leaseHeldBy(describe) {
  return (dir) => {
    try {
      const { state } = describe(dir);
      return state !== "none" && state !== "dead";
    } catch {
      return true;
    }
  };
}

/** Puts the folders that this start set aside into the Trash, then tells the person about everything that is still on this computer. */
export async function completeReset({ outcome, trashItem, dialog, t, log = () => {}, ...checks }) {
  const trash = await trashMoved(outcome, { trashItem, log, ...checks });
  const renamedOnly = outcome.failed.filter((entry) => typeof entry.aside === "string");
  const status = {
    after: outcome.after,
    trashed: trash.trashed,
    keptAside: [...trash.keptAside, ...renamedOnly.map((entry) => ({ path: entry.path, aside: entry.aside }))],
    notMoved: outcome.failed.filter((entry) => typeof entry.aside !== "string").map((entry) => entry.path),
    unlinked: outcome.unlinked,
    reason: outcome.reason ?? null,
  };
  log(`reset: trashed ${status.trashed.length}, not moved ${status.notMoved.length}, kept aside ${status.keptAside.length}, links ${status.unlinked.length}${status.reason ? `, ${status.reason}` : ""}`);
  const paragraphs = [];
  if (status.reason === "busy") paragraphs.push(t("native.dialog.deleteEverythingFailed.running"));
  if (status.reason === "invalid") paragraphs.push(t("native.dialog.deleteEverythingFailed.nothing"));
  if (status.notMoved.length > 0) paragraphs.push(t("native.dialog.deleteEverythingFailed.notMoved", { paths: status.notMoved.join("\n") }));
  if (status.keptAside.length > 0) paragraphs.push(t("native.dialog.deleteEverythingFailed.notTrashed", { paths: status.keptAside.map((entry) => entry.aside).join("\n") }));
  if (status.unlinked.length > 0) paragraphs.push(t("native.dialog.deleteEverythingFailed.linked", { paths: status.unlinked.map((link) => (link.target ? `${link.path} → ${link.target}` : link.path)).join("\n") }));
  if (paragraphs.length > 0) {
    await dialog.showMessageBox({
      type: "warning",
      buttons: [t("native.common.ok")],
      defaultId: 0,
      noLink: true,
      message: t("native.dialog.deleteEverythingFailed.title"),
      detail: paragraphs.join("\n\n"),
    });
  }
  return status;
}

/** The IPC channel of the row in Settings. `guard` wraps a handler so that only the main window's own page reaches it. */
export function installDeleteEverything({ ipcMain, guard, app, dialog, t, allowed, dataDir, environments, signOut, openAtLoginOff, relaunch, quit, log = () => {} }) {
  let busy = false;
  ipcMain.handle("desktop:delete-everything", guard("desktop:delete-everything", async () => {
    if (busy || !allowed()) return "cancelled";
    busy = true;
    let result = "cancelled";
    try {
      const appData = app.getPath("appData");
      const { targets, unverified } = resetTargets({ home: app.getPath("home"), appData, appName: app.getName(), userData: app.getPath("userData"), dataDir: path.resolve(dataDir()), environments: environments(), protect: [app.getAppPath(), path.dirname(process.execPath)] });
      result = await startDeleteEverything({
        dialog, t, signOut, openAtLoginOff, log,
        leave: unverified,
        writeMarker: ({ after, tokenHash }) => writeResetMarker(path.join(appData, RESET_MARKER_FILE), { targets, after, tokenHash }),
        relaunch: (_after, token) => relaunch([...process.argv.slice(1).filter((arg) => !isFinishArg(arg)), finishResetArg(token)]),
        quit,
      });
    } finally {
      if (result !== "started") busy = false;
    }
    return result;
  }));
}

/** Once the app is ready: puts the folders that this start set aside into the Trash, and says so when something is left. */
export function settleReset({ trashItem, dialog, t, log = () => {}, ...checks }) {
  const outcome = lastOutcome;
  if (!outcome) return;
  void completeReset({ outcome, trashItem, dialog, t, log, ...checks }).catch((error) => log(`reset: ${error?.message ?? error}`));
}

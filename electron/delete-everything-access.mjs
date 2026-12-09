import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const ACL_TIMEOUT_MS = 20_000;
const LINUX_LOCAL_FILE_SYSTEMS = new Set(["ext2", "ext3", "ext4", "xfs", "btrfs", "f2fs", "tmpfs"]);
const MAC_LOCAL_FILE_SYSTEMS = new Set(["apfs", "hfs"]);
const WINDOWS_LOCAL_FILE_SYSTEMS = new Set(["NTFS", "ReFS"]);
const DIGITS = /^\d+$/;
const MOUNT_DEVICE = /^(\d+):(\d+)$/;
const MOUNT_ESCAPE = /\\([0-7]{3})/g;
const FD_MOUNT_ID = /^mnt_id:\s*(\d+)\s*$/;
const MOUNT_TABLE = "/proc/self/mountinfo";
const SID = /^S-1-\d+(-\d+)+$/;
const ACE_ALLOWED = 0;
const ACE_DENIED = 1;
const MAX_ACCESS_MASK = 0xffffffff;
const ACE_FLAG_BITS = 0x1f;
const INHERIT_ONLY = 0x08;
const MAC_LISTING = /^d[-rwxsStT]{9}([@+]?) /;
const MAC_ACL_ENTRY = /^\s*(\d+): (user|group):(.+?)(?: inherited)? (allow|deny) ?([a-z_,]*)$/;
const MAC_CHANGE_RIGHTS = new Set(["delete", "delete_child", "add_file", "add_subdirectory", "write", "append", "writesecurity", "chown"]);
const MAC_KNOWN_RIGHTS = new Set([...MAC_CHANGE_RIGHTS, "list", "search", "readattr", "writeattr", "readextattr", "writeextattr", "readsecurity", "file_inherit", "directory_inherit", "limit_inherit", "only_inherit", "read", "execute"]);
const MAC_FILE_SYSTEM_TYPE = /<key>FilesystemType<\/key>\s*<string>([^<]*)<\/string>/g;
const MAC_OWNERS_FLAG = /<key>GlobalPermissionsEnabled<\/key>(\s*<true\/>)?/g;
const MAC_DISK_IDENTIFIER = /^disk\d+(?:s\d+)*$/;
const PATH_OPEN = "is on a path that another account can change";
const PATH_UNREADABLE = "is on a path whose access rules cannot be read";
const OTHER_DISK = "is on a disk that does not enforce its access rules on this computer";
const PATH_REPARSE = "is on a path through a junction or a mounted volume";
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

const ACL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$paths = @($env:RESET_ACL_DIRS.Split([char]10) | Where-Object { $_ })",
  "$dirs = @($paths | ForEach-Object {",
  "  $dir = $_",
  "  $raw = [Security.AccessControl.RawSecurityDescriptor]::new([IO.Directory]::GetAccessControl($dir).GetSecurityDescriptorBinaryForm(), 0)",
  "  $dacl = $raw.DiscretionaryAcl",
  "  $aces = @(if ($null -ne $dacl) { foreach ($ace in $dacl) {",
  "    $known = $ace -is [Security.AccessControl.KnownAce]",
  "    [ordered]@{",
  "      type = [int]$ace.AceType",
  "      sid = $(if ($known) { $ace.SecurityIdentifier.Value } else { $null })",
  "      mask = $(if ($known) { ([int64]$ace.AccessMask) -band 4294967295 } else { $null })",
  "      flags = [int]$ace.AceFlags",
  "      callback = ($ace -is [Security.AccessControl.QualifiedAce]) -and $ace.IsCallback",
  "    }",
  "  } })",
  "  [ordered]@{",
  "    owner = $(if ($null -ne $raw.Owner) { $raw.Owner.Value } else { $null })",
  "    daclPresent = ($raw.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclPresent) -ne 0",
  "    count = $(if ($null -ne $dacl) { $dacl.Count } else { $null })",
  "    aces = $aces",
  "    reparse = (([int][IO.File]::GetAttributes($dir)) -band 0x400) -ne 0",
  "  }",
  "})",
  "$disk = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($paths[-1]))",
  "$drive = [ordered]@{ type = [string]$disk.DriveType; format = $disk.DriveFormat }",
  "$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  "[Console]::Out.Write((ConvertTo-Json -InputObject ([ordered]@{ user = $user; dirs = $dirs; drive = $drive }) -Depth 8 -Compress))",
].join("\n");

/**
 * The owner, DACL and reparse point flag of each folder, and the type and file system of the drive, from Windows
 * PowerShell 5.1, which every supported Windows has. GetAccessRules leaves out a callback ACE, so the script lists
 * the ACEs of the raw DACL with their types. .NET Framework refuses a UNC root as a drive, so the read fails.
 */
export async function readWindowsAcl(dirs) {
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
const isSid = (value) => typeof value === "string" && SID.test(value);
/** An audit flag or an unknown flag on a DACL ACE is outside what this check models. */
const aceFlags = (flags) => Number.isInteger(flags) && flags >= 0 && flags <= 0xff && (flags & ~ACE_FLAG_BITS) === 0;
const rawAce = (ace) =>
  (ace?.type === ACE_ALLOWED || ace?.type === ACE_DENIED) && ace.callback === false && isSid(ace.sid) && Number.isInteger(ace.mask) && ace.mask >= 0 && ace.mask <= MAX_ACCESS_MASK && aceFlags(ace.flags);

/**
 * A folder record is complete only with an owner, a DACL that is present and not NULL, and one record for each ACE of
 * that DACL. Windows evaluates a callback or object ACE by rules that this check does not model, so each ACE must be a
 * plain allow or deny ACE.
 */
function aclTable(acl, dirs) {
  const listed = listOf(acl?.dirs);
  if (!isSid(acl?.user) || listed.length !== dirs.length) return null;
  const table = new Map();
  for (const [index, dir] of listed.entries()) {
    const aces = listOf(dir?.aces);
    if (!isSid(dir?.owner) || dir.daclPresent !== true || !Number.isInteger(dir.count) || dir.count !== aces.length || !aces.every(rawAce) || typeof dir.reparse !== "boolean") return null;
    table.set(dirs[index], { owner: dir.owner, aces, reparse: dir.reparse });
  }
  return { user: acl.user, dirs: table, drive: acl.drive };
}

function aclOpen(dir, user) {
  const trusted = (sid) => sid === user || TRUSTED_SIDS.has(sid);
  // OI, CI and NP change only what new children get and ID only says where the ACE came from, so for the folder that the check reads only IO decides whether the ACE applies.
  const applies = (ace) => (ace.flags & INHERIT_ONLY) === 0;
  return !dir || !trusted(dir.owner) || dir.aces.some((ace) => ace.type === ACE_ALLOWED && applies(ace) && !trusted(ace.sid) && (ace.mask & CHANGE_RIGHTS) !== 0);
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
async function windowsAccessCause(bound, { readAcl }, proof) {
  const dirs = fullPath(bound);
  const acl = aclTable(await readAcl(dirs), dirs);
  if (acl === null) return PATH_UNREADABLE;
  Object.assign(proof, { userSid: acl.user, driveFormat: acl.drive?.format });
  if (acl.drive?.type !== "Fixed" || !WINDOWS_LOCAL_FILE_SYSTEMS.has(acl.drive?.format)) return OTHER_DISK;
  if (dirs.some((dir) => path.dirname(dir) !== dir && acl.dirs.get(dir).reparse)) return PATH_REPARSE;
  return dirs.some((dir) => aclOpen(acl.dirs.get(dir), acl.user)) ? PATH_OPEN : null;
}

function ownerOf(stat) {
  const owner = typeof stat.uid === "bigint" ? Number(stat.uid) : stat.uid;
  if (!Number.isSafeInteger(owner) || owner < 0) throw new Error("a folder on the path has no readable owner");
  return owner;
}

/**
 * Linux POSIX ACLs need no read of their own: with an extended ACL, the group bits of st_mode are the ACL mask, and the
 * mask caps every named user and group entry. fusermount lets an account mount over a folder that it can write, so
 * the set-aside folder itself must also be closed to others.
 */
function posixPathOpen(bound, fsApi, uid) {
  const trusted = (stat) => [uid, 0].includes(ownerOf(stat));
  const writable = (stat) => (Number(stat.mode) & 0o022) !== 0;
  const own = fsApi.lstatSync(bound);
  if (own.isSymbolicLink() || !own.isDirectory() || !trusted(own) || writable(own)) return true;
  return chainOf(bound).some((dir, index, dirs) => {
    const stat = fsApi.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory() || !trusted(stat)) return true;
    if (!writable(stat)) return false;
    return (Number(stat.mode) & 0o1000) === 0 || !trusted(fsApi.lstatSync(index === 0 ? bound : dirs[index - 1]));
  });
}

/**
 * Linux 3.15 and later give the mount ID of an open file in the "mnt_id:" line of /proc/self/fdinfo/<fd>. The mount
 * table is read while the folder is open: the open folder holds its mount, so the kernel cannot give that mount ID to
 * another mount before the read.
 */
export function readFolderMount(dir) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    const fdinfo = fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
    return { dev: String(stat.dev), ino: String(stat.ino), fdinfo, mountinfo: fs.readFileSync(MOUNT_TABLE, "utf8") };
  } finally {
    fs.closeSync(fd);
  }
}

/** The device number that stat gives for a major and minor number: makedev() of glibc and the Linux kernel. */
function linuxDevice(major, minor) {
  const [high, low] = [BigInt(major), BigInt(minor)];
  return String((low & 0xffn) | ((high & 0xfffn) << 8n) | ((low & ~0xffn) << 12n) | ((high & ~0xfffn) << 32n));
}

/**
 * Fields 1, 2 and 3 of each line of the Linux mount table are the mount ID, the ID of the parent mount and the device as
 * major:minor. A parent outside this mount namespace has no line of its own. Field 5 is the mount point, with space,
 * tab, newline and backslash as octal escapes. The field after the "-" separator is the file system type.
 */
export function parseMountTable(text) {
  if (typeof text !== "string") throw new Error("the mount table cannot be read");
  return text.split("\n").filter(Boolean).map((line) => {
    const fields = line.split(" ");
    const separator = fields.indexOf("-");
    const device = MOUNT_DEVICE.exec(fields[2] ?? "");
    if (separator < 6 || fields.length < separator + 4 || !DIGITS.test(fields[0]) || !DIGITS.test(fields[1]) || device === null || !fields[4].startsWith("/")) throw new Error("the mount table has an unknown format");
    return { id: fields[0], parent: fields[1], device: linuxDevice(device[1], device[2]), point: fields[4].replace(MOUNT_ESCAPE, (_, code) => String.fromCharCode(Number.parseInt(code, 8))), type: fields[separator + 1] };
  });
}

function mountsById(table) {
  const byId = new Map();
  for (const mount of table) {
    if (byId.has(mount.id)) throw new Error("the mount table names one mount ID twice");
    byId.set(mount.id, mount);
  }
  return byId;
}

function linuxMountId(fdinfo) {
  const ids = String(fdinfo).split("\n").filter((line) => line.startsWith("mnt_id:"));
  return ids.length === 1 ? (FD_MOUNT_ID.exec(ids[0])?.[1] ?? null) : null;
}

/**
 * The record of the mount that holds the opened folder `dir`. The kernel mount ID of the open folder must name exactly
 * one line of the table, at or above that folder, with the device of the open folder. A btrfs subvolume has a device
 * of its own that its line does not show, so it fails this check.
 */
function openedMount(dir, opened, ctx) {
  const id = linuxMountId(opened?.fdinfo);
  const mount = id === null ? undefined : mountsById(parseMountTable(opened.mountinfo)).get(id);
  if (!mount || !(ctx.same(mount.point, dir) || ctx.inside(mount.point, dir))) throw new Error("the mount of a folder on the path cannot be identified");
  if (mount.device !== opened.dev) throw new Error("the device of a folder on the path is not the device of its mount");
  return mount;
}

/** The line order of the mount table does not prove which mount holds a folder. The kernel does: each folder is opened. */
async function linuxFileSystemsLocal(dirs, ctx, readMount, proof) {
  for (const dir of dirs) {
    const opened = await readMount(dir);
    const stat = ctx.fsApi.lstatSync(dir, { bigint: true });
    if (opened?.dev !== String(stat.dev) || opened.ino !== String(stat.ino)) throw new Error("the opened folder is not the folder on the path");
    const mount = openedMount(dir, opened, ctx);
    if (!LINUX_LOCAL_FILE_SYSTEMS.has(mount.type)) return false;
    Object.assign(proof, { mountId: mount.id, mountPoint: mount.point, device: mount.device, type: mount.type });
  }
  return true;
}

/**
 * Why the set-aside folder is no longer on the mount that the access check proved, or null. The new record must pass
 * the same checks and name the same mount ID, mount point, device and file system. The reader must answer at once: the
 * Trash call follows this check with no await between them.
 */
export function linuxMountCause(bound, { dev, ino }, proof, readMount, ctx) {
  let opened;
  try {
    opened = readMount(bound);
  } catch (error) {
    return `its mount cannot be read (${error?.code ?? error?.message ?? error})`;
  }
  if (typeof opened?.then === "function") {
    opened.then(() => {}, () => {});
    return "its mount cannot be read at once";
  }
  if (opened?.dev !== dev || opened.ino !== ino) return "another folder";
  let mount;
  try {
    mount = openedMount(bound, opened, ctx);
  } catch (error) {
    return `its mount cannot be identified (${error?.message ?? error})`;
  }
  const same = mount.id === proof.mountId && mount.point === proof.mountPoint && mount.device === proof.device && mount.type === proof.type;
  return same && LINUX_LOCAL_FILE_SYSTEMS.has(mount.type) ? null : "another mount";
}

/** The name of the device that holds a folder, such as disk3s5. */
export async function macDeviceName(dir) {
  const { stdout } = await execFileAsync("/usr/bin/stat", ["-f", "%Sd", "--", dir], { timeout: ACL_TIMEOUT_MS });
  return stdout;
}

/** `diskutil info` takes a disk identifier, a device node, a mount point or a UUID, not any folder. */
export async function macVolumeInfo(identifier) {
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
 * macOS gives an ACL in a structured form only to native code, so this check reads the text of `ls -lde`: the line of
 * the folder, then one line per ACL entry, "<index>: <user|group>:<name> [inherited] <allow|deny> <rights and flags>".
 * The marker after the mode is "+" with an ACL and "@" with extended attributes, which hides the "+". Null when the
 * text has another form, a right that this check does not know, or entries that do not agree with the marker.
 */
function macAclEntries(text) {
  if (typeof text !== "string") return null;
  const [listing, ...lines] = text.split("\n").filter((line) => line !== "");
  const marker = MAC_LISTING.exec(listing ?? "")?.[1];
  if (marker === undefined || (marker === "+" && lines.length === 0) || (marker === "" && lines.length > 0)) return null;
  const entries = [];
  for (const [index, line] of lines.entries()) {
    const match = MAC_ACL_ENTRY.exec(line);
    if (!match || match[1] !== String(index) || match[3].trim() === "") return null;
    const rights = match[5].split(",").filter(Boolean);
    if (!rights.every((right) => MAC_KNOWN_RIGHTS.has(right))) return null;
    entries.push({ principal: `${match[2]}:${match[3]}`, allow: match[4] === "allow", rights });
  }
  return entries;
}

/** `ls` gives a refused read only as text, such as "ls: <path>: Operation not permitted". */
function lsFailure(error) {
  const text = String(error?.stderr || error?.message || error).trim();
  const code = text.endsWith(": Operation not permitted") ? "EPERM" : text.endsWith(": Permission denied") ? "EACCES" : error?.code;
  return Object.assign(new Error(text), { code });
}

/** Any warning fails the read: `ls` may leave out an ACL that it cannot read. */
export async function macFolderAcl(dir) {
  let result;
  try {
    result = await execFileAsync("/bin/ls", ["-lde", "--", dir], { timeout: ACL_TIMEOUT_MS });
  } catch (error) {
    throw lsFailure(error);
  }
  if (result.stderr) throw lsFailure({ stderr: result.stderr });
  return result.stdout;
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

async function posixAccessCause(bound, ctx, { uid, readMacAcl, readMacDevice, readMacVolume, readMount, userName }, proof) {
  if (posixPathOpen(bound, ctx.fsApi, uid)) return PATH_OPEN;
  const dirs = fullPath(bound);
  if (ctx.platform === "darwin") {
    if (!(await macFileSystemsLocal(dirs, ctx.fsApi, { readMacDevice, readMacVolume }))) return OTHER_DISK;
    return macAclCause(dirs, { readMacAcl, userName });
  }
  if (ctx.platform !== "linux") return OTHER_DISK;
  return (await linuxFileSystemsLocal(dirs, ctx, readMount, proof)) ? null : OTHER_DISK;
}

/**
 * Threat model: other non-admin accounts on this computer. Out of scope: the same user, root or administrator, and accounts with backup or restore privilege.
 *
 * The Trash takes a path, not an open folder, so what this check proves must stay true until the Trash call ends. For
 * each folder from the root down to the set-aside folder, the check proves that only a trusted account can change the
 * path or the access rules that it read:
 * - to rename, replace or mount over an entry, an account needs write or delete rights on a folder of the path;
 * - to change an owner or a rule, an account must be the owner or root, or have writesecurity or chown on macOS, or
 *   WRITE_DAC or WRITE_OWNER on Windows;
 * - the check finds these rights only for trusted accounts, on a volume that enforces them.
 * That volume is ext2, ext3, ext4, xfs, btrfs, f2fs or tmpfs by the kernel mount ID on Linux, APFS or HFS+ with owners
 * enabled on macOS, and a fixed NTFS or ReFS drive with no junction or mounted volume below its root on Windows. An
 * owner, rule or mount that the check cannot read keeps the folder aside, and so does any other platform.
 * `proof` gets what the later checks need: the user SID and drive format on Windows, the mount ID, mount point, device
 * and file system type of the folder on Linux, and the error of a read that failed.
 */
export async function accessCause(bound, ctx, readers, proof = {}) {
  try {
    return ctx.platform === "win32" ? await windowsAccessCause(bound, readers, proof) : await posixAccessCause(bound, ctx, readers, proof);
  } catch (error) {
    proof.failure = error;
    readers.log(`reset: the folder permissions cannot be read (${error?.message ?? error})`);
    return PATH_UNREADABLE;
  }
}

export function currentUserName() {
  try {
    return os.userInfo().username;
  } catch {
    return null;
  }
}

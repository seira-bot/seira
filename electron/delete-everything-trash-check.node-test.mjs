import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { confirmArrival } from "./delete-everything.mjs";
import { readFolderMount } from "./delete-everything-access.mjs";
import { ARRIVAL_DENIED, arrivalVerdict, systemTrashFolders } from "./delete-everything-trash-check.mjs";
import { folder, realFs, statWith } from "./fixtures/delete-everything.mjs";
import { OWNER, USER_SID, aclReader, chainFs, fakeTrashOf, macReaders, moveInto, mountReader, readerTable, setAside, trashWith } from "./fixtures/delete-everything-trash.mjs";

const NOT_CONFIRMED = /the Trash took a folder, but the app cannot confirm that it is there/;
const under = (dir, top) => dir === top || dir.startsWith(`${top}/`);
const denied = (code) => Object.assign(new Error(`${code}: operation not permitted`), { code });

test("AC-40: a folder that the Trash call renames into a Trash folder counts as confirmed", async (t) => {
  const { aside, outcome } = setAside(t);
  const bound = realpathSync.native(aside);
  const bin = fakeTrashOf(bound);
  folder(path.join(bin, "older"));
  writeFileSync(path.join(bin, "note.txt"), "x");
  const result = await trashWith(outcome, { fsApi: chainFs() });
  assert.deepEqual(result.calls, [bound]);
  assert.deepEqual(result.trashed, [{ path: bound, confirmed: true }]);
  assert.deepEqual(result.lines, []);
  assert.equal(existsSync(path.join(bin, path.basename(bound), "bots.json")), true);
});

test("AC-40: a resolved Trash call that leaves the folder at its new name is not confirmed", async (t) => {
  const { aside, outcome } = setAside(t);
  const bound = realpathSync.native(aside);
  const result = await trashWith(outcome, { fsApi: chainFs(), move: false });
  assert.deepEqual(result.calls, [bound]);
  assert.deepEqual(result.trashed, [{ path: bound, confirmed: false }]);
  assert.match(result.lines.at(-1), NOT_CONFIRMED);
  assert.match(result.lines.at(-1), /\(still-there: the folder is still at its new name\)/);
  assert.equal(existsSync(path.join(aside, "bots.json")), true);
});

test("AC-40: another folder in the Trash does not confirm a folder that the Trash call put somewhere else", async (t) => {
  const { box, aside, outcome } = setAside(t);
  const bound = realpathSync.native(aside);
  const elsewhere = path.join(box.root, "elsewhere");
  const onTrash = (folderPath) => {
    folder(path.join(fakeTrashOf(folderPath), path.basename(folderPath)), { "bots.json": "[]" });
    renameSync(folderPath, elsewhere);
  };
  const result = await trashWith(outcome, { fsApi: chainFs(), move: false, onTrash });
  assert.deepEqual(result.calls, [bound]);
  assert.deepEqual(result.trashed, [{ path: bound, confirmed: false }]);
  assert.match(result.lines.at(-1), /\(not-found: the Trash does not show the folder\)/);
  assert.equal(existsSync(path.join(elsewhere, "bots.json")), true);
});

test("AC-40: a missing, failing or empty Trash reader, or a Trash folder that cannot be listed, does not confirm a folder", async (t) => {
  const readers = {
    "no reader": [null, /\(no-trash: no Trash reader\)/],
    "a reader that throws": [() => { throw new Error("no Trash"); }, /the Trash cannot be found \(no Trash\)/],
    "a reader that rejects": [async () => { throw new Error("no Trash"); }, /the Trash cannot be found \(no Trash\)/],
    "a reader that gives no list": [() => "not a list", /\(no-trash: the Trash reader gave no list\)/],
    "a reader with no Trash folder": [() => [], /the Trash does not show the folder/],
    "a Trash folder that is not a path": [() => [null, 7], /the Trash does not show the folder/],
    "a Trash folder that does not exist": [(bound) => [path.join(fakeTrashOf(bound), "missing")], /\(not-found: the Trash does not show the folder; a Trash folder does not exist\)/],
  };
  for (const [name, [trashFolders, cause]] of Object.entries(readers)) {
    const { aside, outcome } = setAside(t);
    const bound = realpathSync.native(aside);
    const result = await trashWith(outcome, { fsApi: chainFs(), trashFolders });
    assert.deepEqual(result.trashed, [{ path: bound, confirmed: false }], name);
    assert.match(result.lines.at(-1), NOT_CONFIRMED, name);
    assert.match(result.lines.at(-1), cause, name);
    assert.equal(existsSync(path.join(fakeTrashOf(bound), path.basename(bound))), true, `${name}: the folder is in the Trash all the same`);
  }
  for (const code of ["EPERM", "EACCES"]) {
    const { aside, outcome } = setAside(t);
    const bound = realpathSync.native(aside);
    const base = chainFs();
    const fsApi = { ...base, readdirSync: (dir, options) => {
      if (dir === fakeTrashOf(bound)) throw denied(code);
      return base.readdirSync(dir, options);
    } };
    const result = await trashWith(outcome, { fsApi });
    assert.deepEqual(result.trashed, [{ path: bound, confirmed: false }], code);
    assert.match(result.lines.at(-1), new RegExp(`\\(${ARRIVAL_DENIED}: the Trash does not show the folder; a Trash folder cannot be listed \\(${code}\\)\\)`), code);
  }
  const { aside, outcome } = setAside(t);
  const bound = realpathSync.native(aside);
  const base = chainFs();
  let trashed = false;
  const fsApi = { ...base, lstatSync: (file, options) => {
    if (trashed && file === bound) throw denied("EACCES");
    return base.lstatSync(file, options);
  } };
  const result = await trashWith(outcome, { fsApi, onTrash: () => { trashed = true; } });
  assert.deepEqual(result.trashed, [{ path: bound, confirmed: false }], "a new name that cannot be read");
  assert.match(result.lines.at(-1), /\(unreadable: its new name cannot be read \(EACCES\)\)/);
});

test("AC-40: the Trash reader gets what the access check proved: the mount on Linux, the user SID and drive format on Windows", async (t) => {
  for (const [platform, extra, expected] of [
    ["linux", { fsApi: chainFs() }, (dev) => ({ mountId: "1", mountPoint: "/", device: dev, type: "ext4" })],
    ["win32", { readAcl: aclReader().read }, () => ({ userSid: USER_SID, driveFormat: "NTFS" })],
  ]) {
    const { aside, outcome } = setAside(t);
    const bound = realpathSync.native(aside);
    const seen = [];
    const trashFolders = (folderPath, proof) => {
      seen.push([folderPath, { ...proof }]);
      return [fakeTrashOf(folderPath)];
    };
    const result = await trashWith(outcome, { platform, ...extra, trashFolders });
    assert.deepEqual(seen, [[bound, expected(outcome.moved[0].dev)]], platform);
    assert.deepEqual(result.trashed, [{ path: bound, confirmed: true }], platform);
  }
});

test("AC-40: on Linux the real reader finds a folder in the home Trash, the Trash in XDG_DATA_HOME, or a Trash folder of its mount", { skip: process.platform !== "linux" }, async (t) => {
  const homeTrash = (home) => path.join(home, ".local", "share", "Trash", "files");
  const cases = {
    "the home Trash": ({ home }) => [{}, homeTrash(home)],
    "the Trash in XDG_DATA_HOME": ({ top }) => [{ XDG_DATA_HOME: path.join(top, "xdg") }, path.join(top, "xdg", "Trash", "files")],
    "the .Trash/<uid> folder of the mount": ({ top }) => [{}, path.join(top, ".Trash", String(OWNER), "files")],
    "the .Trash-<uid> folder of the mount": ({ top }) => [{}, path.join(top, `.Trash-${OWNER}`, "files")],
  };
  for (const [name, make] of Object.entries(cases)) {
    const { box, aside, outcome } = setAside(t);
    const bound = realpathSync.native(aside);
    const top = realpathSync.native(box.root);
    const home = realpathSync.native(box.home);
    const [env, bin] = make({ home, top });
    const trashFolders = systemTrashFolders({ platform: "linux", home, env, uid: OWNER });
    const readMount = mountReader((dir) => (under(dir, top) ? "31" : "30"), { table: readerTable(["/", "ext4", "30"], [top, "ext4", "31"]) }).read;
    const result = await trashWith(outcome, { fsApi: chainFs(), move: false, onTrash: (folderPath) => moveInto(bin, folderPath), readMount, trashFolders });
    assert.deepEqual(result.trashed, [{ path: bound, confirmed: true }], name);
    assert.deepEqual(result.lines, [], name);
    assert.deepEqual(trashFolders(bound, { mountPoint: top }), [path.join(env.XDG_DATA_HOME ?? path.join(home, ".local", "share"), "Trash", "files"), path.join(top, ".Trash", String(OWNER), "files"), path.join(top, `.Trash-${OWNER}`, "files")], name);
  }
  const { box } = setAside(t);
  const home = realpathSync.native(box.home);
  for (const XDG_DATA_HOME of ["", "relative/data"]) {
    assert.deepEqual(systemTrashFolders({ platform: "linux", home, env: { XDG_DATA_HOME }, uid: OWNER })("/x/.deleted-a", {}), [homeTrash(home)], `XDG_DATA_HOME "${XDG_DATA_HOME}"`);
  }
  assert.deepEqual(systemTrashFolders({ platform: "linux", home, env: {}, uid: null })("/x/.deleted-a", { mountPoint: "/x" }), [homeTrash(home)], "no uid, no Trash folder of the mount");
});

test("AC-40: the macOS reader lists ~/.Trash and the .Trashes folder of the volume, the Windows reader the Recycle Bin of the user SID", (t) => {
  const { box, aside } = setAside(t);
  const bound = realpathSync.native(aside);
  const top = realpathSync.native(box.root);
  const fsApi = realFs({ lstatSync: (file, options) => statWith(lstatSync(file, options), { dev: under(file, top) ? 7 : 8 }) });
  assert.deepEqual(systemTrashFolders({ platform: "darwin", home: "/Users/me", uid: 501, fsApi })(bound), ["/Users/me/.Trash", path.join(top, ".Trashes", "501")]);
  const unreadable = realFs({ lstatSync: () => { throw denied("EPERM"); } });
  assert.throws(() => systemTrashFolders({ platform: "darwin", home: "/Users/me", uid: 501, fsApi: unreadable })(bound), { code: "EPERM" }, "a volume that cannot be read");
  const windows = systemTrashFolders({ platform: "win32" });
  assert.deepEqual(windows("D:\\Users\\me\\.deleted-x-seira", { userSid: USER_SID }), [`D:\\$Recycle.Bin\\${USER_SID}`]);
  for (const userSid of [undefined, "", "me", "S-1-x"]) assert.deepEqual(windows("D:\\Users\\me\\.deleted-x-seira", { userSid }), [], `user SID ${userSid}`);
  for (const platform of ["freebsd", "aix", "android"]) assert.deepEqual(systemTrashFolders({ platform })(bound, {}), [], platform);
});

test("AC-40: a Trash folder counts only when it is a folder on the device of the moved folder, on a path that only trusted accounts can change", async (t) => {
  const cases = {
    "a link to a folder": ({ bin, top }) => {
      const real = path.join(top, "real-bin");
      const onTrash = (folderPath) => {
        moveInto(real, folderPath);
        mkdirSync(path.dirname(bin), { mode: 0o755 });
        symlinkSync(real, bin, "dir");
      };
      return { trashFolders: () => [bin], onTrash, code: "untrusted", cause: /a Trash folder is a link or not a folder/ };
    },
    "a folder above it that others can write": ({ bin, top }) => ({ trashFolders: () => [bin], fsApi: chainFs({ [path.join(top, "bin")]: { mode: 0o40777 } }), code: "untrusted", cause: /a Trash folder is on a path that another account can change/ }),
    "a folder above it that another account owns": ({ bin, top }) => ({ trashFolders: () => [bin], fsApi: chainFs({ [path.join(top, "bin")]: { uid: OWNER + 1 } }), code: "untrusted", cause: /a Trash folder is on a path that another account can change/ }),
    "a Trash folder on a disk that does not enforce its access rules": ({ bin, top }) => ({
      trashFolders: () => [bin],
      readMount: mountReader((dir) => (dir === bin ? "31" : "30"), { table: readerTable(["/", "ext4", "30"], [path.join(top, "bin"), "nfs", "31"]) }).read,
      code: "untrusted",
      cause: /a Trash folder is on a disk that does not enforce its access rules/,
    }),
    "a Trash folder whose access check throws": ({ bin }) => ({
      trashFolders: () => [bin],
      readMount: (dir) => {
        if (dir === bin) throw new Error("no mount");
        return mountReader().read(dir);
      },
      code: "unreadable",
      cause: /\(unreadable: the Trash does not show the folder; the access rules of a Trash folder cannot be read \(no mount\)\)/,
    }),
    "a Trash folder on another device": ({ bin }) => {
      const base = chainFs();
      const fsApi = { ...base, lstatSync: (file, options) => {
        const stat = base.lstatSync(file, options);
        return options?.bigint && file === bin ? statWith(stat, { dev: stat.dev + 1n }) : stat;
      } };
      return { trashFolders: () => [bin], fsApi, code: "not-found", cause: /\(not-found: the Trash does not show the folder; a Trash folder is on another device\)/ };
    },
  };
  for (const [name, make] of Object.entries(cases)) {
    const { box, aside, outcome } = setAside(t);
    const bound = realpathSync.native(aside);
    const top = realpathSync.native(box.root);
    const bin = path.join(top, "bin", "files");
    const { code, cause, onTrash = (folderPath) => moveInto(bin, folderPath), fsApi = chainFs(), ...options } = make({ bin, top });
    const result = await trashWith(outcome, { fsApi, move: false, onTrash, ...options });
    assert.deepEqual(result.calls, [bound], name);
    assert.deepEqual(result.trashed, [{ path: bound, confirmed: false }], name);
    assert.match(result.lines.at(-1), new RegExp(`the Trash took a folder, but the app cannot confirm that it is there \\(${code}: `), name);
    assert.match(result.lines.at(-1), cause, name);
  }
  const { box, aside, outcome } = setAside(t);
  const bound = realpathSync.native(aside);
  const bin = path.join(realpathSync.native(box.root), "bin", "files");
  const refused = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  const readMount = (dir) => {
    if (dir === bin) throw refused;
    return mountReader().read(dir);
  };
  const result = await trashWith(outcome, { fsApi: chainFs(), move: false, onTrash: (folderPath) => moveInto(bin, folderPath), trashFolders: () => [bin], readMount });
  assert.deepEqual(result.trashed, [{ path: bound, confirmed: false }], "a refused read of the access rules");
  assert.match(result.lines.at(-1), /\(denied: the Trash does not show the folder; the access rules of a Trash folder cannot be read \(EACCES\)\)/, "a refused read of the access rules");
});

test("AC-40: on macOS a refused read of the access rules of the Trash gives the code of an expected refusal", async (t) => {
  const { aside, outcome } = setAside(t);
  const bound = realpathSync.native(aside);
  const readers = macReaders();
  const readMacAcl = async (dir) => {
    if (dir === fakeTrashOf(bound)) throw Object.assign(new Error(`ls: ${dir}: Operation not permitted`), { code: "EPERM" });
    return readers.options.readMacAcl(dir);
  };
  const result = await trashWith(outcome, { fsApi: chainFs(), ...readers.options, readMacAcl });
  assert.deepEqual(result.trashed, [{ path: bound, confirmed: false }]);
  assert.match(result.lines.at(-1), /\(denied: the Trash does not show the folder; the access rules of a Trash folder cannot be read \(EPERM\)\)/);
});

test("AC-40: a Trash folder that is swapped while it is listed does not confirm the folder", async (t) => {
  const { box, aside, outcome } = setAside(t);
  const bound = realpathSync.native(aside);
  const bin = fakeTrashOf(bound);
  const old = path.join(realpathSync.native(box.root), "old-bin");
  const base = chainFs();
  let swapped = false;
  const fsApi = { ...base, readdirSync: (dir, options) => {
    if (dir === bin && !swapped) {
      swapped = true;
      renameSync(bin, old);
      mkdirSync(bin, { mode: 0o755 });
      renameSync(path.join(old, path.basename(bound)), path.join(bin, path.basename(bound)));
    }
    return readdirSync(dir, options);
  } };
  const result = await trashWith(outcome, { fsApi });
  assert.equal(swapped, true);
  assert.deepEqual(result.trashed, [{ path: bound, confirmed: false }]);
  assert.match(result.lines.at(-1), /\(untrusted: the Trash does not show the folder; a Trash folder changed while it was read\)/);
  assert.equal(existsSync(path.join(bin, path.basename(bound), "bots.json")), true, "the folder is in the new Trash folder all the same");
});

test("AC-40: one folder with the identity of the moved folder in two Trash folders does not confirm it, and one Trash folder named twice counts once", async (t) => {
  const { box, aside, outcome } = setAside(t);
  const bound = realpathSync.native(aside);
  const bin = fakeTrashOf(bound);
  const twin = folder(path.join(realpathSync.native(box.root), "bin-2", "twin"));
  const { dev, ino } = outcome.moved[0];
  const base = chainFs();
  const fsApi = { ...base, lstatSync: (file, options) => {
    const stat = base.lstatSync(file, options);
    return options?.bigint && file === twin ? statWith(stat, { dev: BigInt(dev), ino: BigInt(ino) }) : stat;
  } };
  const ambiguous = await trashWith(outcome, { fsApi, trashFolders: () => [bin, path.dirname(twin)] });
  assert.deepEqual(ambiguous.trashed, [{ path: bound, confirmed: false }]);
  assert.match(ambiguous.lines.at(-1), /\(ambiguous: 2 entries of the Trash have the identity of the folder\)/);

  const again = setAside(t);
  const againBound = realpathSync.native(again.aside);
  const result = await trashWith(again.outcome, { fsApi: chainFs(), trashFolders: (folderPath) => [fakeTrashOf(folderPath), fakeTrashOf(folderPath)] });
  assert.deepEqual(result.trashed, [{ path: againBound, confirmed: true }]);
  assert.deepEqual(result.lines, []);
});

test("AC-40: a folder without a usable device and inode number is not confirmed, and no Trash folder is read", async (t) => {
  const { aside, outcome } = setAside(t);
  const bound = realpathSync.native(aside);
  const real = outcome.moved[0];
  moveInto(fakeTrashOf(bound), bound);
  const read = [];
  const options = { fsApi: chainFs(), platform: "linux", uid: OWNER, readMount: mountReader().read, trashFolders: (folderPath) => { read.push(folderPath); return [fakeTrashOf(folderPath)]; } };
  for (const bad of ["0", "", "007", "-1", "1e3", undefined]) {
    for (const entry of [{ dev: bad, ino: real.ino }, { dev: real.dev, ino: bad }]) {
      const cause = await confirmArrival({ bound, ...entry, proof: {} }, options);
      assert.equal(cause?.code, "identity", `dev ${entry.dev}, ino ${entry.ino}`);
    }
  }
  assert.deepEqual(read, []);
  assert.equal(await confirmArrival({ bound, dev: real.dev, ino: real.ino, proof: {} }, options), null, "the real device and inode number");
  assert.deepEqual(read, [bound]);
});

test("AC-40: on Windows only a folder on an NTFS drive can be confirmed, because Node gives part of a ReFS file ID", async (t) => {
  for (const [format, confirmed] of [["NTFS", true], ["ReFS", false]]) {
    const { aside, outcome } = setAside(t);
    const bound = realpathSync.native(aside);
    const result = await trashWith(outcome, { platform: "win32", readAcl: aclReader(undefined, { type: "Fixed", format }).read });
    assert.deepEqual(result.calls, [bound], format);
    assert.deepEqual(result.trashed, [{ path: bound, confirmed }], format);
    if (!confirmed) assert.match(result.lines.at(-1), /\(identity: only an NTFS file ID identifies a folder on Windows\)/, format);
  }
});

test("AC-40: on Linux the real mount reader and Trash folders confirm a folder in a temporary home Trash", { skip: process.platform !== "linux" }, async (t) => {
  for (const name of ["the home Trash", "the Trash in XDG_DATA_HOME"]) {
    const { box, aside, outcome } = setAside(t);
    const bound = realpathSync.native(aside);
    const home = realpathSync.native(box.home);
    const env = name === "the home Trash" ? {} : { XDG_DATA_HOME: path.join(realpathSync.native(box.root), "xdg") };
    const bin = path.join(env.XDG_DATA_HOME ?? path.join(home, ".local", "share"), "Trash", "files");
    const trashFolders = systemTrashFolders({ platform: "linux", home, env, uid: OWNER });
    const result = await trashWith(outcome, { fsApi: chainFs(), readMount: readFolderMount, trashFolders, move: false, onTrash: (folderPath) => moveInto(bin, folderPath) });
    assert.deepEqual(result.trashed, [{ path: bound, confirmed: true }], name);
    assert.deepEqual(result.lines, [], name);
    assert.equal(existsSync(path.join(bin, path.basename(bound), "bots.json")), true, name);
  }
});

const failure = (code) => Object.assign(new Error(`${code}: the read failed`), { code });

/** The chainFs folders, with a failed listing, a failed bigint stat or another device for the paths given. */
function failingFs({ listing = {}, stat = {}, device = [] } = {}) {
  const base = chainFs();
  return { ...base,
    readdirSync: (dir, options) => {
      if (listing[dir]) throw listing[dir];
      return readdirSync(dir, options);
    },
    lstatSync: (file, options) => {
      if (options?.bigint && stat[file]) throw stat[file];
      const real = base.lstatSync(file, options);
      return options?.bigint && device.includes(file) ? statWith(real, { dev: real.dev + 1n }) : real;
    } };
}

/** A set-aside folder that the fake Trash call moves into a Trash folder that also holds the folder "other", and two more candidate Trash folders. */
function threeTrashFolders(t) {
  const { box, aside, outcome } = setAside(t);
  const bound = realpathSync.native(aside);
  const top = realpathSync.native(box.root);
  const bin = fakeTrashOf(bound);
  const other = folder(path.join(bin, "other"));
  const [second, third] = ["bin-2", "bin-3"].map((name) => folder(path.join(top, name)));
  return { outcome, bound, top, bin, other, second, third };
}

test("AC-40: one match does not confirm the folder when another verified Trash folder, or an entry of one, cannot be read", async (t) => {
  const cases = {
    "a second Trash folder that cannot be listed (EIO)": ({ second }) => [{ listing: { [second]: failure("EIO") } }, "unreadable", /a Trash folder cannot be listed \(EIO\)/],
    "a second Trash folder that cannot be listed (EACCES)": ({ second }) => [{ listing: { [second]: failure("EACCES") } }, "denied", /a Trash folder cannot be listed \(EACCES\)/],
    "an entry that cannot be read (EIO)": ({ other }) => [{ stat: { [other]: failure("EIO") } }, "unreadable", /an entry of a Trash folder cannot be read \(EIO\)/],
    "an entry that cannot be read (EACCES)": ({ other }) => [{ stat: { [other]: failure("EACCES") } }, "denied", /an entry of a Trash folder cannot be read \(EACCES\)/],
    "a second Trash folder that cannot be read (EIO)": ({ second }) => [{ stat: { [second]: failure("EIO") } }, "unreadable", /a Trash folder cannot be read \(EIO\)/],
  };
  for (const [name, make] of Object.entries(cases)) {
    const fixtureTrash = threeTrashFolders(t);
    const { outcome, bound, second } = fixtureTrash;
    const [failures, code, detail] = make(fixtureTrash);
    const result = await trashWith(outcome, { fsApi: failingFs(failures), trashFolders: (folderPath) => [fakeTrashOf(folderPath), second] });
    assert.deepEqual(result.calls, [bound], name);
    assert.deepEqual(result.trashed, [{ path: bound, confirmed: false }], name);
    assert.match(result.lines.at(-1), new RegExp(`\\(${code}: the Trash shows the folder, but a Trash folder was not read in full; `), name);
    assert.match(result.lines.at(-1), detail, name);
  }
});

test("AC-40: one match confirms the folder when the other candidates do not exist or are on another device, or when an entry went away", async (t) => {
  const cases = {
    "an entry that went away": ({ other }) => [{ stat: { [other]: failure("ENOENT") } }, (bin) => [bin]],
    "a Trash folder that does not exist": ({ top }) => [{}, (bin) => [path.join(top, "missing", "files"), bin]],
    "a Trash folder on another device": ({ second }) => [{ device: [second] }, (bin) => [bin, second]],
  };
  for (const [name, make] of Object.entries(cases)) {
    const fixtureTrash = threeTrashFolders(t);
    const [failures, candidates] = make(fixtureTrash);
    const result = await trashWith(fixtureTrash.outcome, { fsApi: failingFs(failures), trashFolders: (folderPath) => candidates(fakeTrashOf(folderPath)) });
    assert.deepEqual(result.trashed, [{ path: fixtureTrash.bound, confirmed: true }], name);
    assert.deepEqual(result.lines, [], name);
  }
});

test("AC-40: the code is \"denied\" only when every failed read was refused, and the detail names every failure", async (t) => {
  const cases = {
    "a refused listing, then a failed listing": [{ second: "EACCES", third: "EIO" }, "unreadable"],
    "a failed listing, then a refused listing": [{ second: "EIO", third: "EPERM" }, "unreadable"],
    "two refused listings": [{ second: "EACCES", third: "EPERM" }, ARRIVAL_DENIED],
  };
  for (const [name, [codes, expected]] of Object.entries(cases)) {
    const { outcome, bound, second, third } = threeTrashFolders(t);
    const listing = { [second]: failure(codes.second), [third]: failure(codes.third) };
    const result = await trashWith(outcome, { fsApi: failingFs({ listing }), trashFolders: (folderPath) => [fakeTrashOf(folderPath), second, third] });
    assert.deepEqual(result.trashed, [{ path: bound, confirmed: false }], name);
    assert.match(result.lines.at(-1), new RegExp(`\\(${expected}: the Trash shows the folder, but a Trash folder was not read in full; a Trash folder cannot be listed \\(${codes.second}\\); a Trash folder cannot be listed \\(${codes.third}\\)\\)`), name);
  }
  const { outcome, bound, top, second } = threeTrashFolders(t);
  const link = path.join(top, "bin-link");
  symlinkSync(second, link, "dir");
  const result = await trashWith(outcome, { fsApi: failingFs({ listing: { [second]: failure("EACCES") } }), trashFolders: (folderPath) => [fakeTrashOf(folderPath), second, link] });
  assert.deepEqual(result.trashed, [{ path: bound, confirmed: false }], "a refused listing and a link");
  assert.match(result.lines.at(-1), /\(untrusted: the Trash shows the folder, but a Trash folder was not read in full; a Trash folder cannot be listed \(EACCES\); a Trash folder is a link or not a folder\)/, "a refused listing and a link");
});

test("AC-40: on macOS a failed read of the volume of the folder does not confirm it, and does not count as a refused read", async (t) => {
  const { box, aside, outcome } = setAside(t);
  const bound = realpathSync.native(aside);
  const volume = realFs({ lstatSync: () => { throw failure("EPERM"); } });
  const trashFolders = systemTrashFolders({ platform: "darwin", home: realpathSync.native(box.home), uid: OWNER, fsApi: volume });
  const result = await trashWith(outcome, { fsApi: chainFs(), ...macReaders().options, trashFolders });
  assert.deepEqual(result.calls, [bound]);
  assert.deepEqual(result.trashed, [{ path: bound, confirmed: false }]);
  assert.match(result.lines.at(-1), /\(no-trash: the Trash cannot be found \(EPERM: the read failed\)\)/);
});

test("AC-40: a check outside the app counts only a confirmed folder, and warns only for a macOS result whose every failed read was refused", async (t) => {
  const causeWith = async (codes) => {
    const { outcome, bound, second, third } = threeTrashFolders(t);
    const listing = { [second]: failure(codes[0]), [third]: failure(codes[1]) };
    const fsApi = failingFs({ listing });
    const options = { fsApi, platform: "linux", uid: OWNER, readMount: mountReader().read, trashFolders: (folderPath) => [fakeTrashOf(folderPath), second, third] };
    moveInto(fakeTrashOf(bound), bound);
    return confirmArrival({ bound, dev: outcome.moved[0].dev, ino: outcome.moved[0].ino, proof: {} }, options);
  };
  const mixed = await causeWith(["EACCES", "EIO"]);
  const refused = await causeWith(["EACCES", "EPERM"]);
  assert.equal(arrivalVerdict(mixed, "darwin"), "failed", "a refused read and a failed read on macOS");
  assert.equal(arrivalVerdict(refused, "darwin"), "warning", "only refused reads on macOS");
  for (const platform of ["win32", "linux"]) assert.equal(arrivalVerdict(refused, platform), "failed", `only refused reads on ${platform}`);
  assert.equal(arrivalVerdict(null, "darwin"), "confirmed");
  for (const code of ["unreadable", "untrusted", "ambiguous", "not-found", "no-trash", "identity", "still-there"]) assert.equal(arrivalVerdict({ code, detail: "" }, "darwin"), "failed", code);
  assert.equal(arrivalVerdict(undefined, "darwin"), "failed", "no result");
});

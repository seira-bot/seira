import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { finishReset, trashMoved } from "./delete-everything.mjs";
import { APP, busy, fixture, folder, realFs, statWith } from "./fixtures/delete-everything.mjs";
import { OWNER, USER_SID, ace, aclReader, chainAbove, chainFs, fakeTrashOf, fileSystemPlist, macListing, macReaders, mountTable, mountsAt, setAside, trashWith, twoAside, volumePlist, withMountTable } from "./fixtures/delete-everything-trash.mjs";

test("the Trash gets each moved folder, and a refusal keeps the folder under its new name (AC-22)", async (t) => {
  const { args } = fixture(t);
  const outcome = await finishReset(args);
  const refused = outcome.moved[1];
  const trashed = [];
  const result = await trashMoved(outcome, {
    trashItem: async (folderPath) => {
      if (folderPath === refused.aside) throw new Error("no trash here");
      trashed.push(folderPath);
    },
    trashFolders: () => [],
  });
  assert.equal(result.trashed.length, outcome.moved.length - 1);
  assert.deepEqual(result.keptAside, [{ path: refused.path, aside: refused.aside }]);
  assert.equal(existsSync(refused.aside), true, "the folder is not deleted");
  assert.deepEqual(trashed, result.trashed.map((entry) => entry.path));
  assert.equal("deleted" in result, false);
});

test("a set-aside folder that is not the folder that was moved is not sent to the Trash (AC-29)", async (t) => {
  const { box, args } = fixture(t);
  const outcome = await finishReset(args);
  const [replaced, gone, linked] = outcome.moved;
  renameSync(replaced.aside, path.join(box.root, "was"));
  folder(replaced.aside);
  renameSync(gone.aside, path.join(box.root, "gone"));
  renameSync(linked.aside, path.join(box.root, "linked"));
  symlinkSync(path.join(box.root, "linked"), linked.aside, "dir");
  const trashed = [];
  const lines = [];
  const result = await trashMoved(outcome, { trashItem: async (folderPath) => { trashed.push(folderPath); }, log: (line) => lines.push(line), trashFolders: () => [] });
  assert.deepEqual(result.keptAside.map((entry) => entry.aside), [replaced.aside, gone.aside, linked.aside]);
  assert.deepEqual(trashed, outcome.moved.slice(3).map((entry) => entry.aside));
  assert.deepEqual(lines.filter((line) => line.includes("set-aside")).map((line) => /\(([^)]+)\)/.exec(line)[1]), ["another folder", "missing", "link"]);
});

test("AC-35: a mount point in the Linux mount table at or in a folder on the same device stops its move", async (t) => {
  for (const where of ["at", "inside"]) {
    const { box, args, targets } = fixture(t, "seira reset\\");
    const data = path.join(box.home, ".seira");
    const point = where === "at" ? realpathSync.native(data) : path.join(realpathSync.native(data), "bots");
    assert.match(point, / /, "the escapes in the table must be decoded to match");
    const outcome = await finishReset({ ...args, platform: "linux", fsApi: withMountTable(mountTable(point)) });
    assert.deepEqual(outcome.failed, [{ path: data, code: "MOUNT" }], where);
    assert.equal(existsSync(path.join(data, "bots.json")), true, where);
    assert.equal(outcome.moved.length, targets.length - 1, where);
  }
});

test("AC-35: an unreadable or unknown Linux mount table moves nothing, and macOS and Windows do not read it", async (t) => {
  const broken = {
    unreadable: { mounts: () => { throw Object.assign(new Error("no table"), { code: "EACCES" }); } },
    empty: { mounts: () => [] },
    garbled: { fsApi: withMountTable("garbage\n") },
    "no mount point": { fsApi: withMountTable("20 1 8:1 / rw - ext4 /dev/sda1 rw\n") },
  };
  for (const [name, extra] of Object.entries(broken)) {
    const { box, args, targets } = fixture(t);
    const outcome = await finishReset({ ...args, platform: "linux", ...extra });
    assert.deepEqual(outcome.failed, targets.map((target) => ({ path: target.path, code: "MOUNT" })), name);
    assert.deepEqual(outcome.moved, [], name);
    assert.equal(existsSync(path.join(box.home, ".seira", "bots.json")), true, name);
  }
  for (const platform of ["darwin", "win32"]) {
    const { args, targets } = fixture(t);
    const outcome = await finishReset({ ...args, platform, mounts: () => { throw new Error("read"); } });
    assert.equal(outcome.moved.length, targets.length, platform);
  }
});

test("AC-35: the mount check runs at each move attempt and sees a mount that appears during a retry", async (t) => {
  for (const change of ["table", "device"]) {
    const { box, args, targets } = fixture(t);
    const victim = path.join(box.appData, APP);
    const inner = folder(path.join(victim, "inner"));
    const points = mountsAt("/");
    let blocked = false;
    let reads = 0;
    const fsApi = realFs({
      renameSync: (from, to) => {
        if (from !== victim || blocked) return renameSync(from, to);
        blocked = true;
        if (change === "table") points.push(...mountsAt(inner));
        throw busy();
      },
      lstatSync: (file, options) => {
        const stat = lstatSync(file, options);
        return change === "device" && blocked && file === inner && options?.bigint ? statWith(stat, { dev: stat.dev + 1n }) : stat;
      },
    });
    const outcome = await finishReset({ ...args, platform: "linux", fsApi, mounts: () => { reads += 1; return points; } });
    assert.deepEqual(outcome.failed, [{ path: victim, code: "MOUNT" }], change);
    assert.equal(existsSync(path.join(victim, "credentials.bin")), true, change);
    assert.equal(outcome.moved.length, targets.length - 1, change);
    assert.equal(reads, targets.length + 1, `${change}: one read of the table per attempt`);
  }
});

test("AC-35: a Windows volume mount point, listed as a link but a folder on another volume, stops the move", async (t) => {
  const { box, args, targets } = fixture(t);
  const data = path.join(box.home, ".seira");
  const volume = folder(path.join(data, "volume"));
  const asLink = (name) => ({ name, isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true });
  const fsApi = realFs({
    readdirSync: (dir, options) => readdirSync(dir, options).map((item) => (dir === data && item.name === "volume" ? asLink(item.name) : item)),
    lstatSync: (file, options) => {
      const stat = lstatSync(file, options);
      return file === volume && options?.bigint ? statWith(stat, { dev: stat.dev + 1n }) : stat;
    },
  });
  const outcome = await finishReset({ ...args, platform: "win32", fsApi });
  assert.deepEqual(outcome.failed, [{ path: data, code: "MOUNT" }]);
  assert.equal(existsSync(path.join(data, "bots.json")), true);
  assert.equal(outcome.moved.length, targets.length - 1);
});

test("AC-35: a mount in a set-aside folder keeps it out of the Trash", async (t) => {
  for (const kind of ["table", "device"]) {
    const { aside, inner, outcome } = setAside(t);
    const fsApi = chainFs();
    const shifted = { ...fsApi, lstatSync: (file, options) => {
      const stat = fsApi.lstatSync(file, options);
      return file === inner && options?.bigint ? statWith(stat, { dev: stat.dev + 1n }) : stat;
    } };
    const result = await trashWith(outcome, kind === "table" ? { fsApi, mounts: () => mountsAt("/", inner) } : { fsApi: shifted, mounts: () => mountsAt("/") });
    assert.deepEqual(result.calls, [], kind);
    assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], kind);
    assert.match(result.lines[0], /MOUNT/, kind);
  }
  const { aside, outcome } = setAside(t);
  assert.deepEqual((await trashWith(outcome, { fsApi: chainFs(), mounts: () => mountsAt("/") })).calls, [aside], "the same folder without a mount goes to the Trash");
});

test("AC-36: a folder on the path that others can write keeps the set-aside folder out of the Trash", async (t) => {
  for (const mode of [0o40775, 0o40757, 0o40777]) {
    for (const which of ["parent", "higher"]) {
      const { box, aside, outcome, home } = setAside(t);
      const dir = which === "parent" ? home : realpathSync.native(box.root);
      const result = await trashWith(outcome, { fsApi: chainFs({ [dir]: { mode } }) });
      const name = `${which} ${mode.toString(8)}`;
      assert.deepEqual(result.calls, [], name);
      assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], name);
      assert.equal(existsSync(path.join(aside, "bots.json")), true, name);
    }
  }
  const { aside, outcome } = setAside(t);
  assert.deepEqual((await trashWith(outcome, { fsApi: chainFs() })).calls, [aside], "the same folder on a closed path goes to the Trash");
});

test("AC-36: a folder on the path that another account owns keeps the set-aside folder out of the Trash; the system account does not", async (t) => {
  for (const [owner, trashed] of [[OWNER + 1, false], [0, true], [OWNER, true]]) {
    const { box, aside, outcome } = setAside(t);
    const result = await trashWith(outcome, { fsApi: chainFs({ [realpathSync.native(box.root)]: { uid: owner } }) });
    assert.deepEqual(result.calls, trashed ? [aside] : [], `owner ${owner}`);
  }
});

test("AC-36: a sticky folder that others can write is safe only when the next folder below it is the person's or the system's", async (t) => {
  for (const [owner, trashed] of [[OWNER, true], [0, true], [OWNER + 1, false]]) {
    const { aside, outcome, home } = setAside(t);
    const result = await trashWith(outcome, { fsApi: chainFs({ [home]: { uid: 0, mode: 0o41777 }, [aside]: { uid: owner } }) });
    assert.deepEqual(result.calls, trashed ? [aside] : [], `set-aside folder owner ${owner}`);
  }
});

test("AC-36: the Trash gets the canonical path when the home is reached through a link", async (t) => {
  const { box, aside, outcome } = setAside(t);
  const alias = path.join(box.root, "alias");
  symlinkSync(box.home, alias, "dir");
  const through = { ...outcome, moved: outcome.moved.map((entry) => ({ ...entry, path: path.join(alias, ".seira"), aside: path.join(alias, path.basename(entry.aside)) })) };
  const bound = realpathSync.native(aside);
  const result = await trashWith(through, { fsApi: chainFs() });
  assert.deepEqual(result.calls, [bound]);
  assert.deepEqual(result.trashed, [{ path: bound, confirmed: true }]);
  assert.notEqual(through.moved[0].aside, result.calls[0]);
});

test("AC-36: on Windows the owner and access rules of each folder on the path decide", async (t) => {
  const deleteChild = ace("S-1-5-32-545", 0x40);
  const at = (target, apply) => (listed, dirs) => apply(listed[dirs.indexOf(target)]);
  const cases = [
    ["only trusted accounts", () => () => {}, true],
    ["FILE_DELETE_CHILD for Users on the parent", ({ home }) => at(home, (dir) => dir.aces.push(deleteChild)), false],
    ["the same rule only for the folders below", ({ home }) => at(home, (dir) => dir.aces.push({ ...deleteChild, flags: 0x08 })), true],
    ["a Deny rule", ({ home }) => at(home, (dir) => dir.aces.push({ ...deleteChild, type: 1 })), true],
    ["GENERIC_WRITE for Everyone on the root", () => at("/", (dir) => dir.aces.push(ace("S-1-1-0", 0x40000000))), false],
    ["DELETE for Everyone on the set-aside folder", ({ aside }) => at(aside, (dir) => dir.aces.push(ace("S-1-1-0", 0x10000))), false],
    ["an owner that is not trusted", ({ home }) => at(home, (dir) => { dir.owner = "S-1-5-32-545"; }), false],
    ["the system accounts as owners", () => (listed) => listed.forEach((dir, index) => { dir.owner = ["S-1-5-18", "S-1-5-32-544", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"][index % 3]; }), true],
    ["one ACE written as an object", () => (listed) => listed.forEach((dir) => { dir.aces = dir.aces[0]; }), true],
    ["an ACE without its mask", ({ home }) => at(home, (dir) => { delete dir.aces[0].mask; }), false],
    ["a folder missing from the answer", () => (listed) => { listed.pop(); }, false],
  ];
  for (const [name, make, trashed] of cases) {
    const fixtureAside = setAside(t);
    const reader = aclReader(make(fixtureAside));
    const result = await trashWith(fixtureAside.outcome, { platform: "win32", readAcl: reader.read });
    assert.deepEqual(result.calls, trashed ? [fixtureAside.aside] : [], name);
    const trashRead = trashed ? [[fixtureAside.home, ...chainAbove(fixtureAside.home), fakeTrashOf(fixtureAside.aside)]] : [];
    assert.deepEqual(reader.calls, [[fixtureAside.home, ...chainAbove(fixtureAside.home), fixtureAside.aside], ...trashRead], `${name}: the path, then the Trash folder after the call`);
  }
  for (const failure of [async () => { throw new Error("powershell failed"); }, async () => "not an answer", async () => ({ user: USER_SID })]) {
    const { aside, outcome } = setAside(t);
    const result = await trashWith(outcome, { platform: "win32", readAcl: failure });
    assert.deepEqual(result.calls, []);
    assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }]);
  }
});

test("AC-36: the identity check runs after the path and mount checks, right before the Trash", async (t) => {
  for (const during of ["path", "mount"]) {
    const { box, aside, outcome, home } = setAside(t);
    const first = path.join(box.root, "first");
    let swapped = false;
    const swap = () => {
      if (swapped) return;
      swapped = true;
      renameSync(aside, first);
      folder(aside, { "other.txt": "other" });
    };
    const fsApi = chainFs({}, during === "path"
      ? { onChainStat: (file) => { if (file === home) swap(); } }
      : { readdirSync: (dir, options) => { if (dir === aside) swap(); return readdirSync(dir, options); } });
    const result = await trashWith(outcome, { fsApi, mounts: () => mountsAt("/") });
    assert.equal(swapped, true, during);
    assert.deepEqual(result.calls, [], during);
    assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], during);
    assert.match(result.lines.at(-1), /another folder/, during);
    assert.equal(existsSync(path.join(first, "bots.json")), true, during);
    assert.equal(existsSync(path.join(aside, "other.txt")), true, during);
  }
});

test("AC-38: a set-aside folder that another account owns stays out of the Trash", async (t) => {
  for (const [owner, trashed] of [[OWNER + 1, false], [0, true], [OWNER, true]]) {
    const { aside, outcome } = setAside(t);
    const result = await trashWith(outcome, { fsApi: chainFs({ [realpathSync.native(aside)]: { uid: owner } }) });
    assert.deepEqual(result.calls, trashed ? [aside] : [], `owner ${owner}`);
    if (!trashed) assert.match(result.lines[0], /another account can change/);
  }
});

test("AC-38: the path check of each set-aside folder runs right before its own Trash", async (t) => {
  const { aside, second, outcome, appData } = twoAside(t);
  const patch = {};
  const result = await trashWith(outcome, { fsApi: chainFs(patch), onTrash: () => { patch[appData] = { mode: 0o40777 }; } });
  assert.deepEqual(result.calls, [aside], "the first folder goes while its path is closed");
  assert.deepEqual(result.keptAside, [{ path: outcome.moved[1].path, aside: second }], "the path of the second one opened after the first Trash");
});

test("AC-38: on Windows the access rules are read for each set-aside folder, with its path, right before its own Trash", async (t) => {
  const { aside, second, outcome, home, appData } = twoAside(t);
  let afterFirst = false;
  const opened = aclReader((listed) => {
    if (afterFirst) listed.at(-1).aces.push(ace("S-1-1-0", 0x10000));
  });
  const bound = realpathSync.native(aside);
  const result = await trashWith(outcome, { platform: "win32", readAcl: opened.read, onTrash: () => { afterFirst = true; } });
  assert.deepEqual(opened.calls, [[home, ...chainAbove(home), bound], [home, ...chainAbove(home), fakeTrashOf(bound)], [appData, ...chainAbove(appData), realpathSync.native(second)]]);
  assert.deepEqual(result.calls, [aside]);
  assert.deepEqual(result.keptAside, [{ path: outcome.moved[1].path, aside: second }]);

  const plain = aclReader();
  const pair = twoAside(t);
  const bounds = [realpathSync.native(pair.aside), realpathSync.native(pair.second)];
  const both = await trashWith(pair.outcome, { platform: "win32", readAcl: plain.read });
  assert.deepEqual(both.calls, bounds);
  assert.deepEqual(plain.calls.map((dirs) => dirs.at(-1)), bounds.flatMap((folderPath) => [folderPath, fakeTrashOf(folderPath)]), "one read for each set-aside folder and one for its Trash folder");
});

test("AC-38: on Windows the drive must be a fixed NTFS or ReFS drive, with no junction or mounted volume below its root", async (t) => {
  const reparseAt = (key) => (fixtureAside) => (listed, dirs) => { listed[dirs.indexOf(fixtureAside[key])].reparse = true; };
  const none = () => () => {};
  const cases = [
    ["a fixed NTFS drive", none, { type: "Fixed", format: "NTFS" }, true],
    ["a fixed ReFS drive", none, { type: "Fixed", format: "ReFS" }, true],
    ["a reparse point at the drive root", () => (listed, dirs) => { listed[dirs.indexOf("/")].reparse = true; }, { type: "Fixed", format: "NTFS" }, true],
    ["a reparse point on a middle folder", reparseAt("middle"), { type: "Fixed", format: "NTFS" }, false],
    ["a reparse point on the parent folder", reparseAt("home"), { type: "Fixed", format: "NTFS" }, false],
    ["a reparse point on the set-aside folder", reparseAt("bound"), { type: "Fixed", format: "NTFS" }, false],
    ["a network drive", none, { type: "Network", format: "NTFS" }, false],
    ["a removable drive", none, { type: "Removable", format: "NTFS" }, false],
    ["a FAT32 drive", none, { type: "Fixed", format: "FAT32" }, false],
    ["an exFAT drive", none, { type: "Fixed", format: "exFAT" }, false],
    ["no drive format", none, { type: "Fixed" }, false],
    ["no drive", none, null, false],
    ["a drive that is not an object", none, "C:\\", false],
    ["a folder without its reparse flag", () => (listed) => { delete listed[0].reparse; }, { type: "Fixed", format: "NTFS" }, false],
    ["a reparse flag that is not a boolean", () => (listed) => { listed[0].reparse = "false"; }, { type: "Fixed", format: "NTFS" }, false],
  ];
  for (const [name, make, drive, trashed] of cases) {
    const fixtureAside = setAside(t);
    const keys = { ...fixtureAside, middle: realpathSync.native(fixtureAside.box.root), bound: realpathSync.native(fixtureAside.aside) };
    const result = await trashWith(fixtureAside.outcome, { platform: "win32", readAcl: aclReader(make(keys), drive).read });
    assert.deepEqual(result.calls, trashed ? [fixtureAside.aside] : [], name);
    if (!trashed) assert.deepEqual(result.keptAside, [{ path: fixtureAside.outcome.moved[0].path, aside: fixtureAside.aside }], name);
  }
  const { aside, outcome } = setAside(t);
  const failed = await trashWith(outcome, { platform: "win32", readAcl: async () => { throw new Error("DriveInfo refused the drive"); } });
  assert.deepEqual(failed.calls, [], "a reader error");
  assert.deepEqual(failed.keptAside, [{ path: outcome.moved[0].path, aside }], "a reader error");
});

test("AC-38: on macOS an ACL entry that lets another account change a folder on the path keeps the set-aside folder out of the Trash", async (t) => {
  const on = (key, text) => (fixtureAside) => (dir) => (dir === (key === "/" ? "/" : fixtureAside[key]) ? text : "");
  const cases = [
    ["no ACL", () => () => "", true],
    ["a deny entry only", on("home", " 0: group:everyone deny delete\n"), true],
    ["delete_child for everyone on the parent", on("home", " 0: group:everyone deny delete\n 1: group:everyone allow list,search,delete_child\n"), false],
    ["an inherited add_file for another user", on("home", " 0: user:alice inherited allow list,add_file,search\n"), false],
    ["add_subdirectory higher up", on("root", " 0: group:staff allow add_subdirectory\n"), false],
    ["writesecurity on the root", on("/", " 0: group:everyone allow writesecurity\n"), false],
    ["delete on the set-aside folder", on("bound", " 0: group:staff allow delete\n"), false],
    ["chown on the set-aside folder", on("bound", " 0: user:alice allow chown\n"), false],
    ["an entry only for the folders below", on("home", " 0: group:everyone allow add_file,delete_child,file_inherit,directory_inherit,only_inherit\n"), true],
    ["the person's own account", on("home", " 0: user:me allow list,add_file,delete_child,delete\n"), true],
    ["the system accounts", on("home", " 0: user:root allow delete_child\n 1: group:admin allow add_file\n 2: group:wheel inherited allow chown\n"), true],
    ["read rights only", on("home", " 0: group:everyone allow list,search,readattr,readextattr,readsecurity\n"), true],
  ];
  for (const [name, make, trashed] of cases) {
    const fixtureAside = setAside(t);
    const keys = { ...fixtureAside, root: chainAbove(fixtureAside.home)[0], bound: realpathSync.native(fixtureAside.aside) };
    const readers = macReaders({ acl: make(keys) });
    const result = await trashWith(fixtureAside.outcome, { fsApi: chainFs(), ...readers.options });
    assert.deepEqual(result.calls, trashed ? [fixtureAside.aside] : [], name);
    if (trashed) assert.deepEqual(readers.calls, [keys.home, ...chainAbove(keys.home), keys.bound, keys.home, ...chainAbove(keys.home), fakeTrashOf(keys.bound)], `${name}: every folder from the root down is read, for the folder and for its Trash folder`);
  }
});

test("AC-38: on macOS an ACL that cannot be read or has an unknown form keeps the set-aside folder out of the Trash", async (t) => {
  const reads = {
    "a failed read": () => { throw new Error("ls failed"); },
    "no output": () => "",
    "unknown output": () => "garbage\n",
    "a file instead of a folder": (dir) => `-rw-r--r--  1 me  staff  0 Dec  4 10:00 ${dir}\n`,
    "an entry of unknown type": (dir) => macListing(dir, " 0: group:everyone unknown delete\n"),
    "an entry without a principal kind": (dir) => macListing(dir, " 0: everyone allow list\n"),
  };
  for (const [name, read] of Object.entries(reads)) {
    const { aside, outcome } = setAside(t);
    const result = await trashWith(outcome, { fsApi: chainFs(), ...macReaders({ read }).options });
    assert.deepEqual(result.calls, [], name);
    assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], name);
  }
});

test("AC-38: on macOS only an APFS or HFS+ volume lets a set-aside folder go to the Trash", async (t) => {
  const volumes = [
    ["apfs", async () => fileSystemPlist("apfs"), true],
    ["hfs", async () => fileSystemPlist("hfs"), true],
    ["smbfs", async () => fileSystemPlist("smbfs"), false],
    ["msdos", async () => fileSystemPlist("msdos"), false],
    ["exfat", async () => fileSystemPlist("exfat"), false],
    ["no FilesystemType key", async () => volumePlist("\t<key>FilesystemName</key>\n\t<string>APFS</string>\n"), false],
    ["two FilesystemType keys", async () => volumePlist("\t<key>FilesystemType</key>\n\t<string>apfs</string>\n\t<key>FilesystemType</key>\n\t<string>smbfs</string>\n"), false],
    ["no property list", async () => "Could not find disk\n", false],
    ["a failed read", async () => { throw new Error("diskutil failed"); }, false],
  ];
  for (const [name, volume, trashed] of volumes) {
    const { aside, outcome } = setAside(t);
    const readers = macReaders({ volume });
    const result = await trashWith(outcome, { fsApi: chainFs(), ...readers.options });
    assert.deepEqual(result.calls, trashed ? [aside] : [], name);
    if (!trashed) assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], name);
  }
});

test("AC-38: on macOS the volume of each device on the path is read once, by its disk identifier, and each one must be APFS or HFS+", async (t) => {
  for (const [other, trashed] of [["apfs", true], ["msdos", false]]) {
    const { aside, outcome, home } = setAside(t);
    const above = chainAbove(home);
    const bound = realpathSync.native(aside);
    const devices = Object.fromEntries([[home, { dev: 777 }], [bound, { dev: 777 }], [fakeTrashOf(bound), { dev: 777 }], ...above.map((dir) => [dir, { dev: 778 }])]);
    const readers = macReaders({
      device: async (dir) => (dir === home ? "disk3s5\n" : "disk3s1s1\n"),
      volume: async (identifier) => fileSystemPlist(identifier === "disk3s5" ? "apfs" : other),
    });
    const result = await trashWith(outcome, { fsApi: chainFs(devices), ...readers.options });
    const checks = trashed ? 2 : 1;
    assert.deepEqual(readers.deviceCalls, Array(checks).fill([home, above[0]]).flat(), `${other}: one device name for each device, for the folder and then for its Trash folder`);
    assert.deepEqual(readers.volumeCalls, Array(checks).fill(["disk3s5", "disk3s1s1"]).flat(), `${other}: diskutil gets the disk identifier`);
    assert.deepEqual(result.calls, trashed ? [aside] : [], other);
  }
});

test("AC-38: on macOS a device name that is not a disk identifier keeps the set-aside folder out of the Trash", async (t) => {
  const names = {
    "a device node": async () => "/dev/disk3s5\n",
    "an automount map": async () => "map auto_home\n",
    "no output": async () => "",
    "an unknown device": async () => "???\n",
    "two names": async () => "disk3s5\ndisk3s1\n",
    "a failed read": async () => { throw new Error("stat failed"); },
  };
  for (const [name, device] of Object.entries(names)) {
    const { aside, outcome } = setAside(t);
    const readers = macReaders({ device });
    const result = await trashWith(outcome, { fsApi: chainFs(), ...readers.options });
    assert.deepEqual(result.calls, [], name);
    assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], name);
    assert.deepEqual(readers.volumeCalls, [], `${name}: diskutil is not called`);
  }
});

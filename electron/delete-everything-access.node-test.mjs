import assert from "node:assert/strict";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { parseMountTable, readFolderMount } from "./delete-everything-access.mjs";
import { folder, realFs } from "./fixtures/delete-everything.mjs";
import {
  FULL, OWNERS_OFF, OWNERS_ON, ace, aclReader, chainAbove, chainFs, fdinfoWith, fileSystemPlist, macListing, macReaders, mountReader, mountsAt, readerTable, setAside, trashWith, typedMountTable,
} from "./fixtures/delete-everything-trash.mjs";

const UNREADABLE = /access rules cannot be read/;
const OPEN = /another account can change/;
const OTHER_DISK = /does not enforce its access rules/;
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Linux checks with a mount table in mountinfo form, from the device of each opened folder, and a fake kernel mount reader. */
const linuxWith = (table, idOf, extra) => ({
  fsApi: chainFs({}, { readFileSync: (file, options) => (file === "/proc/self/mountinfo" ? table("8:1") : readFileSync(file, options)) }),
  mounts: undefined,
  readMount: mountReader(idOf, { table, ...extra }).read,
});
const under = (dir, top) => dir === top || dir.startsWith(`${top}/`);

test("AC-39: on Linux the kernel mount ID of each folder picks its mount record, in either order of two records at one mount point", async (t) => {
  for (const order of ["ext4 first", "zfs first"]) {
    for (const [pick, trashed] of [["31", true], ["32", false]]) {
      const { aside, outcome, home } = setAside(t);
      const records = [[home, "ext4", "31"], [home, "zfs", "32"]];
      const table = readerTable(["/", "ext4", "30"], ...(order === "ext4 first" ? records : records.reverse()));
      const result = await trashWith(outcome, linuxWith(table, (dir) => (under(dir, home) ? pick : "30")));
      const name = `${order}, mount ID ${pick}`;
      assert.deepEqual(result.calls, trashed ? [aside] : [], name);
      if (!trashed) assert.match(result.lines.at(-1), OTHER_DISK, name);
    }
  }
});

test("AC-39: on Linux only ext2, ext3, ext4, xfs, btrfs, f2fs and tmpfs let a set-aside folder go to the Trash", async (t) => {
  const cases = [
    ...["ext2", "ext3", "ext4", "xfs", "btrfs", "f2fs", "tmpfs"].map((type) => [type, type, "ext4", true]),
    ...["zfs", "overlay", "ecryptfs", "bcachefs", "jfs", "reiserfs", "nilfs2", "nfs4", "fuse.sshfs", "cifs"].map((type) => [type, type, "ext4", false]),
    ["overlay at the root above an ext4 home", "ext4", "overlay", false],
  ];
  for (const [name, homeType, rootType, trashed] of cases) {
    const { aside, outcome, home } = setAside(t);
    const table = readerTable(["/", rootType, "30"], [home, homeType, "31"]);
    const result = await trashWith(outcome, linuxWith(table, (dir) => (under(dir, home) ? "31" : "30")));
    assert.deepEqual(result.calls, trashed ? [aside] : [], name);
    if (!trashed) assert.match(result.lines.at(-1), OTHER_DISK, name);
  }
});

test("AC-39: on Linux a mount that the kernel and the mount table do not name the same way keeps the set-aside folder out of the Trash", async (t) => {
  const plain = (home) => readerTable(["/", "ext4", "30"], [home, "ext4", "31"]);
  const idOf = (home) => (dir) => (under(dir, home) ? "31" : "30");
  const withLine = (home, line) => (device) => `${plain(home)(device)}${line}\n`;
  const cases = {
    "a mount ID that the table does not hold": ({ home }) => linuxWith(plain(home), (dir) => (under(dir, home) ? "99" : "30")),
    "one mount ID twice in the table": ({ home }) => linuxWith(readerTable(["/", "ext4", "30"], [home, "ext4", "30"]), () => "30"),
    "a table line without a mount ID": ({ home }) => linuxWith(withLine(home, "x 1 8:1 / /mnt rw - ext4 /dev/sdb1 rw"), idOf(home)),
    "a table line without a parent ID": ({ home }) => linuxWith(withLine(home, "40 x 8:1 / /mnt rw - ext4 /dev/sdb1 rw"), idOf(home)),
    "a table line whose device is one number": ({ home }) => linuxWith(withLine(home, "40 1 2049 / /mnt rw - ext4 /dev/sdb1 rw"), idOf(home)),
    "a table line whose device is not two numbers": ({ home }) => linuxWith(withLine(home, "40 1 8:x / /mnt rw - ext4 /dev/sdb1 rw"), idOf(home)),
    "a table line whose device has three parts": ({ home }) => linuxWith(withLine(home, "40 1 8:1:2 / /mnt rw - ext4 /dev/sdb1 rw"), idOf(home)),
    "no mount table from the reader": ({ home }) => linuxWith(plain(home), idOf(home), { table: () => undefined }),
    "fdinfo without a mnt_id line": ({ home }) => linuxWith(plain(home), idOf(home), { fdinfo: () => fdinfoWith() }),
    "fdinfo with two mnt_id lines": ({ home }) => linuxWith(plain(home), idOf(home), { fdinfo: (id) => fdinfoWith(`mnt_id:\t${id}`, `mnt_id:\t${id}`) }),
    "a mnt_id that is not a number": ({ home }) => linuxWith(plain(home), idOf(home), { fdinfo: () => fdinfoWith("mnt_id:\tx") }),
    "a record whose mount point is not above the folder": ({ home }) => linuxWith(readerTable(["/", "ext4", "30"], ["/mnt/other", "ext4", "31"]), idOf(home)),
    "an opened folder that is not the folder on the path": ({ home }) => linuxWith(plain(home), idOf(home), { stat: (real) => ({ dev: real.dev, ino: real.ino + 1n }) }),
    "no answer from the reader": () => ({ readMount: async () => undefined }),
  };
  for (const [name, make] of Object.entries(cases)) {
    const fixtureAside = setAside(t);
    const result = await trashWith(fixtureAside.outcome, { fsApi: chainFs(), ...make(fixtureAside) });
    assert.deepEqual(result.calls, [], name);
    assert.deepEqual(result.keptAside, [{ path: fixtureAside.outcome.moved[0].path, aside: fixtureAside.aside }], name);
    assert.match(result.lines[0], /the folder permissions cannot be read/, name);
    assert.match(result.lines.at(-1), UNREADABLE, name);
  }
});

test("AC-39: on Linux the real reader gives the kernel mount ID of the opened folder, and the real mount table holds that ID once", { skip: process.platform !== "linux" }, (t) => {
  const { box, aside } = setAside(t);
  const real = realpathSync.native(aside);
  const before = readdirSync("/proc/self/fd").length;
  const opened = readFolderMount(real);
  assert.equal(readdirSync("/proc/self/fd").length, before, "the reader closes the folder");
  const stat = lstatSync(real, { bigint: true });
  assert.deepEqual([opened.dev, opened.ino], [String(stat.dev), String(stat.ino)]);
  const lines = opened.fdinfo.split("\n").filter((line) => line.startsWith("mnt_id:"));
  assert.equal(lines.length, 1);
  const id = /^mnt_id:\s*(\d+)\s*$/.exec(lines[0])?.[1];
  assert.ok(id, lines[0]);
  const holding = parseMountTable(opened.mountinfo).filter((mount) => mount.id === id);
  assert.equal(holding.length, 1, `mount ID ${id}`);
  assert.ok(holding[0].point === "/" || under(real, holding[0].point), `${holding[0].point} holds ${real}`);
  assert.equal(holding[0].device, opened.dev, `the record of mount ${id} has the device of the opened folder`);
  const link = path.join(box.root, "link");
  symlinkSync(real, link, "dir");
  assert.throws(() => readFolderMount(link), { code: /^(ELOOP|ENOTDIR)$/ }, "a link is not followed");
  const file = path.join(box.root, "file");
  writeFileSync(file, "x");
  assert.throws(() => readFolderMount(file), { code: "ENOTDIR" });
});

test("AC-39: a set-aside folder that another account can write stays out of the Trash, because that account can mount over it", async (t) => {
  for (const [mode, trashed] of [[0o40755, true], [0o40700, true], [0o40775, false], [0o40757, false], [0o40777, false], [0o41777, false]]) {
    for (const platform of ["linux", "darwin"]) {
      const { aside, outcome } = setAside(t);
      const fsApi = chainFs({ [realpathSync.native(aside)]: { mode } });
      const result = await trashWith(outcome, { fsApi, ...(platform === "darwin" ? macReaders().options : {}) });
      const name = `${platform} ${mode.toString(8)}`;
      assert.deepEqual(result.calls, trashed ? [aside] : [], name);
      if (!trashed) assert.match(result.lines.at(-1), OPEN, name);
    }
  }
});

test("AC-39: the Trash call gets the canonical path of the moved folder, with no other task between the last identity read and the call", async (t) => {
  const platforms = {
    linux: () => ({}),
    darwin: () => macReaders().options,
    win32: () => ({ platform: "win32", readAcl: aclReader().read }),
  };
  for (const [platform, readers] of Object.entries(platforms)) {
    const { aside, outcome } = setAside(t);
    const bound = realpathSync.native(aside);
    const base = platform === "win32" ? realFs() : chainFs();
    let pending = false;
    const fsApi = { ...base, lstatSync: (file, options) => {
      if (file === bound) {
        pending = true;
        queueMicrotask(() => { pending = false; });
      }
      return base.lstatSync(file, options);
    } };
    const seen = [];
    const onTrash = (folderPath) => {
      const stat = lstatSync(folderPath, { bigint: true });
      seen.push({ folderPath, pending, dev: String(stat.dev), ino: String(stat.ino) });
    };
    const result = await trashWith(outcome, { fsApi, ...readers(), onTrash });
    assert.deepEqual(seen, [{ folderPath: bound, pending: true, dev: outcome.moved[0].dev, ino: outcome.moved[0].ino }], platform);
    assert.deepEqual(result.trashed, [{ path: bound, confirmed: true }], platform);
  }
});

test("AC-39: a Trash call that fails keeps the set-aside folder under its new name, with the cause in the log", async (t) => {
  const { aside, outcome } = setAside(t);
  const result = await trashWith(outcome, { fsApi: chainFs(), onTrash: () => { throw new Error("the Trash is full"); } });
  assert.deepEqual(result.calls, [realpathSync.native(aside)]);
  assert.deepEqual(result.trashed, []);
  assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }]);
  assert.deepEqual(result.lines, ["reset: the Trash refused a folder (the Trash is full); it stays where it is"]);
  assert.equal(existsSync(path.join(aside, "bots.json")), true);
});

test("AC-39: a folder swapped while an access reader waits stays out of the Trash, and the Trash is not called", async (t) => {
  const cases = {
    linux: (swap) => ({ readMount: async (dir) => { swap(); await settle(); return mountReader().read(dir); } }),
    darwin: (swap) => {
      const { options } = macReaders();
      return { ...options, readMacAcl: async (dir) => { swap(); await settle(); return options.readMacAcl(dir); } };
    },
    win32: (swap) => {
      const reader = aclReader();
      return { platform: "win32", readAcl: async (dirs) => { swap(); await settle(); return reader.read(dirs); } };
    },
  };
  for (const [platform, readersWith] of Object.entries(cases)) {
    const { box, aside, outcome } = setAside(t);
    const first = path.join(box.root, "first");
    let swapped = false;
    const swap = () => {
      if (swapped) return;
      swapped = true;
      renameSync(aside, first);
      folder(aside, { "other.txt": "other" });
    };
    const result = await trashWith(outcome, { fsApi: platform === "win32" ? realFs() : chainFs(), ...readersWith(swap) });
    assert.equal(swapped, true, platform);
    assert.deepEqual(result.calls, [], platform);
    assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], platform);
    assert.match(result.lines.at(-1), /is not the one that was moved \(another folder\)/, platform);
    assert.equal(existsSync(path.join(first, "bots.json")), true, platform);
  }
});

test("AC-39: a platform without proof that its volumes enforce access rules, or a missing reader, keeps the set-aside folder out of the Trash", async (t) => {
  for (const platform of ["freebsd", "openbsd", "netbsd", "aix", "sunos", "android"]) {
    const { outcome } = setAside(t);
    const result = await trashWith(outcome, { fsApi: chainFs(), platform });
    assert.deepEqual(result.calls, [], platform);
    assert.match(result.lines.at(-1), OTHER_DISK, platform);
  }
  const missing = {
    "the Linux mount reader": { readMount: null },
    "the mount table of the Linux mount reader": { readMount: mountReader(undefined, { table: () => null }).read },
    "the macOS ACL reader": { ...macReaders().options, readMacAcl: null },
    "the macOS device reader": { ...macReaders().options, readMacDevice: null },
    "the macOS volume reader": { ...macReaders().options, readMacVolume: null },
    "the Windows ACL reader": { platform: "win32", readAcl: null },
  };
  for (const [name, options] of Object.entries(missing)) {
    const { aside, outcome } = setAside(t);
    const result = await trashWith(outcome, { fsApi: chainFs(), ...options });
    assert.deepEqual(result.calls, [], name);
    assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], name);
    assert.match(result.lines.at(-1), UNREADABLE, name);
  }
});

test("AC-39: on Windows only a complete raw DACL of plain allow and deny ACEs with known flags lets a set-aside folder go to the Trash", async (t) => {
  const atHome = (apply) => ({ home }) => (listed, dirs) => { apply(listed[dirs.indexOf(home)]); };
  const push = (...aces) => atHome((dir) => dir.aces.push(...aces));
  const cases = [
    ["a trusted raw DACL", atHome(() => {}), "trashed"],
    ["a deny ACE for Everyone", push(ace("S-1-1-0", FULL, { type: 1 })), "trashed"],
    ["an empty DACL", atHome((dir) => { dir.aces = []; }), "trashed"],
    ["GENERIC_READ for Everyone", push(ace("S-1-1-0", 0x80000000)), "trashed"],
    ["WRITE_DAC for Everyone, only for the folders below (IO)", push(ace("S-1-1-0", 0x40000, { flags: 0x08 })), "trashed"],
    ["GENERIC_WRITE for Everyone, IO with OI, CI, NP and ID", push(ace("S-1-1-0", 0x40000000, { flags: 0x1f })), "trashed"],
    ["GENERIC_WRITE for Everyone, inherited by children too (OI, CI, ID)", push(ace("S-1-1-0", 0x40000000, { flags: 0x13 })), "open"],
    ["DELETE for Users, not passed on (NP)", push(ace("S-1-5-32-545", 0x10000, { flags: 0x04 })), "open"],
    ["GENERIC_WRITE for Everyone", push(ace("S-1-1-0", 0x40000000)), "open"],
    ["GENERIC_ALL for Users", push(ace("S-1-5-32-545", 0x10000000)), "open"],
    ["WRITE_OWNER for Users", push(ace("S-1-5-32-545", 0x80000)), "open"],
    ["every right for Everyone", push(ace("S-1-1-0", 0xffffffff)), "open"],
    ["a NULL DACL", atHome((dir) => { dir.count = null; dir.aces = []; }), "unreadable"],
    ["no DACL", atHome((dir) => { dir.daclPresent = false; }), "unreadable"],
    ["no DACL flag", atHome((dir) => { delete dir.daclPresent; }), "unreadable"],
    ["a system audit ACE (type 2)", push(ace("S-1-1-0", 0x1, { type: 2 })), "unreadable"],
    ["an allowed object ACE (type 5)", push(ace("S-1-1-0", 0x1, { type: 5 })), "unreadable"],
    ["an allowed callback ACE (type 9)", push(ace("S-1-1-0", 0x1, { type: 9, callback: true })), "unreadable"],
    ["an allow ACE with a condition", push(ace("S-1-1-0", 0x1, { callback: true })), "unreadable"],
    ["a count above the ACE records", atHome((dir) => { dir.count = 3; }), "unreadable"],
    ["a count below the ACE records", atHome((dir) => { dir.count = 1; }), "unreadable"],
    ["a count as text", atHome((dir) => { dir.count = "2"; }), "unreadable"],
    ["an ACE without a SID", push(ace(null, 0x1)), "unreadable"],
    ["an ACE with a name instead of a SID", push(ace("Everyone", 0x1)), "unreadable"],
    ["a mask above 32 bits", push(ace("S-1-1-0", 0x100000000)), "unreadable"],
    ["a negative mask", push(ace("S-1-1-0", -1)), "unreadable"],
    ["a mask that is not an integer", push(ace("S-1-1-0", 1.5)), "unreadable"],
    ["a mask as text", push(ace("S-1-1-0", "1")), "unreadable"],
    ["flags as text", push(ace("S-1-1-0", 0x1, { flags: "8" })), "unreadable"],
    ["no flags", push(ace("S-1-1-0", 0x1, { flags: undefined })), "unreadable"],
    ["flags that are not an integer", push(ace("S-1-1-0", 0x1, { flags: 8.5 })), "unreadable"],
    ["negative flags", push(ace("S-1-1-0", 0x1, { flags: -1 })), "unreadable"],
    ["flags above one byte", push(ace("S-1-1-0", 0x1, { flags: 0x108 })), "unreadable"],
    ["an unknown flag (0x20)", push(ace("S-1-1-0", 0x1, { flags: 0x20 })), "unreadable"],
    ["the successful-access audit flag (0x40)", push(ace("S-1-1-0", 0x1, { flags: 0x40 })), "unreadable"],
    ["the failed-access audit flag (0x80) with IO", push(ace("S-1-1-0", 0x1, { flags: 0x88 })), "unreadable"],
    ["an owner name instead of a SID", atHome((dir) => { dir.owner = "BUILTIN\\Users"; }), "unreadable"],
  ];
  for (const [name, make, expected] of cases) {
    const fixtureAside = setAside(t);
    const result = await trashWith(fixtureAside.outcome, { platform: "win32", readAcl: aclReader(make(fixtureAside)).read });
    assert.deepEqual(result.calls, expected === "trashed" ? [fixtureAside.aside] : [], name);
    if (expected !== "trashed") assert.match(result.lines.at(-1), expected === "open" ? OPEN : UNREADABLE, name);
  }
  const { outcome } = setAside(t);
  const reader = aclReader();
  const result = await trashWith(outcome, { platform: "win32", readAcl: async (dirs) => ({ ...(await reader.read(dirs)), user: "me" }) });
  assert.deepEqual(result.calls, [], "a user name instead of a SID");
  assert.match(result.lines.at(-1), UNREADABLE);
});

test("AC-39: on macOS ACL text whose entries disagree with their order or with the listing keeps the set-aside folder out of the Trash", async (t) => {
  const deny = " 0: group:everyone deny delete\n";
  const reads = {
    "an index gap": [(dir) => macListing(dir, `${deny} 2: group:staff allow list\n`), false],
    "an index repeat": [(dir) => macListing(dir, `${deny} 0: group:staff allow list\n`), false],
    "a first index that is not 0": [(dir) => macListing(dir, " 1: group:staff allow list\n"), false],
    "a + marker with no entry": [(dir) => macListing(dir, "", "+"), false],
    "entries without a marker": [(dir) => macListing(dir, deny, ""), false],
    "an empty principal name": [(dir) => macListing(dir, " 0: user:  allow list\n"), false],
    "no principal name": [(dir) => macListing(dir, " 0: user: allow list\n"), false],
    "an @ marker with entries": [(dir) => macListing(dir, deny, "@"), true],
    "an @ marker with no entry": [(dir) => macListing(dir, "", "@"), true],
    "entries in order after a + marker": [(dir) => macListing(dir, `${deny} 1: group:staff allow list,search\n`), true],
    "no marker and no entry": [(dir) => macListing(dir), true],
  };
  for (const [name, [read, trashed]] of Object.entries(reads)) {
    const { aside, outcome } = setAside(t);
    const result = await trashWith(outcome, { fsApi: chainFs(), ...macReaders({ read }).options });
    assert.deepEqual(result.calls, trashed ? [aside] : [], name);
    if (!trashed) assert.match(result.lines.at(-1), UNREADABLE, name);
  }
});

test("AC-39: on macOS each volume on the path must report owners enabled, once", async (t) => {
  const flags = [
    ["owners enabled", OWNERS_ON, true],
    ["owners disabled", OWNERS_OFF, false],
    ["no owners key", "", false],
    ["the owners key twice", OWNERS_ON + OWNERS_ON, false],
    ["the owners key twice, once disabled", OWNERS_ON + OWNERS_OFF, false],
    ["an owners value that is not a boolean", "\t<key>GlobalPermissionsEnabled</key>\n\t<string>true</string>\n", false],
  ];
  for (const [name, owners, trashed] of flags) {
    const { aside, outcome } = setAside(t);
    const result = await trashWith(outcome, { fsApi: chainFs(), ...macReaders({ volume: async () => fileSystemPlist("apfs", owners) }).options });
    assert.deepEqual(result.calls, trashed ? [aside] : [], name);
    if (!trashed) assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], name);
    if (!trashed) assert.match(result.lines.at(-1), /does not enforce its access rules/, name);
  }
  const { aside, outcome, home } = setAside(t);
  const above = chainAbove(home);
  const devices = Object.fromEntries([[home, { dev: 777 }], [realpathSync.native(aside), { dev: 777 }], ...above.map((dir) => [dir, { dev: 778 }])]);
  const readers = macReaders({
    device: async (dir) => (dir === home ? "disk3s5\n" : "disk3s1s1\n"),
    volume: async (identifier) => fileSystemPlist("apfs", identifier === "disk3s5" ? OWNERS_ON : OWNERS_OFF),
  });
  const result = await trashWith(outcome, { fsApi: chainFs(devices), ...readers.options });
  assert.deepEqual(readers.volumeCalls, ["disk3s5", "disk3s1s1"], "the second device is read too");
  assert.deepEqual(result.calls, [], "owners disabled on the device of the folders above");
});

test("AC-39: on macOS an ACL right that the check does not know keeps the set-aside folder out of the Trash", async (t) => {
  const cases = [
    ["known rights only", " 0: group:everyone deny delete\n 1: group:staff allow list,search,readattr,readextattr,readsecurity,file_inherit,directory_inherit,limit_inherit\n", true],
    ["an unknown right in an allow entry", " 0: group:staff allow list,rename\n", false],
    ["an unknown right in a deny entry", " 0: group:everyone deny delete,unlink\n", false],
    ["an unknown right for the person's own account", " 0: user:me allow list,future_right\n", false],
  ];
  for (const [name, text, trashed] of cases) {
    const { aside, outcome, home } = setAside(t);
    const readers = macReaders({ acl: (dir) => (dir === home ? text : "") });
    const result = await trashWith(outcome, { fsApi: chainFs(), ...readers.options });
    assert.deepEqual(result.calls, trashed ? [aside] : [], name);
    if (!trashed) assert.match(result.lines.at(-1), /access rules cannot be read/, name);
  }
});

test("AC-39: an owner that cannot be read on any folder of the path keeps the set-aside folder out of the Trash", async (t) => {
  const denied = () => Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  const owners = { "a failed read": null, "no owner": { uid: undefined }, "a null owner": { uid: null }, "an owner as text": { uid: "0" }, "a negative owner": { uid: -1 } };
  for (const platform of ["linux", "darwin"]) {
    for (const [name, patch] of Object.entries(owners)) {
      for (const where of ["home", "bound"]) {
        const { aside, outcome, home } = setAside(t);
        const dir = where === "home" ? home : realpathSync.native(aside);
        const base = chainFs(patch === null ? {} : { [dir]: patch });
        const fsApi = patch !== null ? base : { ...base, lstatSync: (file, options) => {
          if (file === dir && !options?.bigint) throw denied();
          return base.lstatSync(file, options);
        } };
        const result = await trashWith(outcome, { fsApi, ...(platform === "darwin" ? macReaders().options : {}) });
        const label = `${platform}, ${name}, ${where}`;
        assert.deepEqual(result.calls, [], label);
        assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], label);
        assert.match(result.lines[0], /the folder permissions cannot be read/, label);
        assert.match(result.lines.at(-1), /access rules cannot be read/, label);
      }
    }
  }
  for (const [name, owner] of [["no owner", undefined], ["a null owner", null], ["an empty owner", ""], ["an owner that is not text", 544]]) {
    const { aside, outcome, home } = setAside(t);
    const result = await trashWith(outcome, { platform: "win32", readAcl: aclReader((listed, dirs) => { listed[dirs.indexOf(home)].owner = owner; }).read });
    assert.deepEqual(result.calls, [], `win32, ${name}`);
    assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], `win32, ${name}`);
    assert.match(result.lines.at(-1), /access rules cannot be read/, `win32, ${name}`);
  }
});

test("AC-39: a folder swapped after the access and mount checks fails the last identity check, and the Trash is not called", async (t) => {
  const { box, aside, outcome } = setAside(t);
  const bound = realpathSync.native(aside);
  const lastMountRead = path.join(bound, "inner");
  const first = path.join(box.root, "first");
  const steps = [];
  const base = chainFs({}, { readdirSync: (dir, options) => {
    if (dir === lastMountRead) steps.push("mount checked");
    return readdirSync(dir, options);
  } });
  const fsApi = { ...base, lstatSync: (file, options) => {
    if (file === bound && options?.bigint) {
      if (steps.at(-1) === "mount checked") {
        renameSync(aside, first);
        folder(aside, { "other.txt": "other" });
        steps.push("swapped");
      }
      steps.push("read");
    }
    return base.lstatSync(file, options);
  } };
  const result = await trashWith(outcome, { fsApi, mounts: () => mountsAt("/") });
  assert.deepEqual(steps, ["read", "read", "read", "mount checked", "swapped", "read"], "identity, mount ID, identity, mount, swap, last identity");
  assert.deepEqual(result.calls, []);
  assert.deepEqual(result.trashed, []);
  assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }]);
  assert.deepEqual(result.lines, ["reset: a set-aside folder changed after its access and mount checks (another folder); it stays where it is"]);
  assert.equal(existsSync(path.join(first, "bots.json")), true, "the moved folder is not deleted");
  assert.equal(existsSync(path.join(aside, "other.txt")), true, "the folder that took its place is not touched");
});

test("AC-41: the Linux mount table gives each record the device number that stat gives for its major:minor", () => {
  const devices = [["8:1", "2049"], ["0:46", "46"], ["259:65536", "268501760"], ["4096:0", "17592186044416"], ["4095:255", "1048575"], ["65536:1048576", "281479271677952"]];
  for (const [device, dev] of devices) assert.equal(parseMountTable(typedMountTable(["/", "ext4", "20", device]))[0].device, dev, device);
  const [record] = parseMountTable(typedMountTable(["/", "ext4", "20", "8:1", "999"]));
  assert.deepEqual([record.id, record.parent], ["20", "999"], "a parent ID that names no record is kept");
  for (const field of ["x 1 8:1", "20 x 8:1", "20 -1 8:1", "20 1 8", "20 1 8:", "20 1 :1", "20 1 8:1:0", "20 1 -8:1", "20 1 8:x"]) {
    assert.throws(() => parseMountTable(`${field} / / rw - ext4 /dev/sda1 rw\n`), /unknown format/, field);
  }
  for (const text of [undefined, null, 7]) assert.throws(() => parseMountTable(text), /cannot be read/, String(text));
});

test("AC-41: on Linux a mount record without the device of the opened folder, as for a btrfs subvolume, keeps the set-aside folder out of the Trash", async (t) => {
  const next = (device) => device.replace(/\d+$/, (minor) => String(Number(minor) + 1));
  for (const [name, table, trashed] of [
    ["the device of the opened folder", (home) => readerTable(["/", "ext4", "30"], [home, "btrfs", "31"]), true],
    ["another device on the record of the folder", (home) => (device) => typedMountTable(["/", "ext4", "30", device], [home, "btrfs", "31", next(device)]), false],
    ["another device on the record of a folder above", (home) => (device) => typedMountTable(["/", "ext4", "30", next(device)], [home, "btrfs", "31", device]), false],
  ]) {
    const { aside, outcome, home } = setAside(t);
    const result = await trashWith(outcome, linuxWith(table(home), (dir) => (under(dir, home) ? "31" : "30")));
    assert.deepEqual(result.calls, trashed ? [aside] : [], name);
    if (trashed) continue;
    assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], name);
    assert.match(result.lines[0], /the device of a folder on the path is not the device of its mount/, name);
    assert.match(result.lines.at(-1), UNREADABLE, name);
  }
});

test("AC-41: on Linux a parent mount ID that names no record of the table does not keep the set-aside folder out of the Trash", async (t) => {
  const { aside, outcome, home } = setAside(t);
  const table = readerTable(["/", "ext4", "30", undefined, "1"], [home, "ext4", "31", undefined, "29"]);
  const result = await trashWith(outcome, linuxWith(table, (dir) => (under(dir, home) ? "31" : "30")));
  assert.deepEqual(result.calls, [aside]);
  assert.deepEqual(result.trashed, [{ path: aside, confirmed: true }]);
});

test("AC-41: on Linux a set-aside folder whose mount ID changes after the access check stays out of the Trash, and the Trash is not called", async (t) => {
  const lastReads = {
    "another mount ID": [(read, dir) => {
      const opened = read(dir);
      return { ...opened, fdinfo: fdinfoWith("mnt_id:\t2"), mountinfo: opened.mountinfo.replace(/^1 /, "2 ") };
    }, /\(another mount\); it stays/],
    "no mount ID": [(read, dir) => ({ ...read(dir), fdinfo: fdinfoWith() }), /\(its mount cannot be identified \(the mount of a folder on the path cannot be identified\)\); it stays/],
    "a mount that cannot be read": [() => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); }, /\(its mount cannot be read \(ENOENT\)\); it stays/],
    "a reader that does not answer at once": [async (read, dir) => read(dir), /\(its mount cannot be read at once\); it stays/],
    "another folder at the last read": [(read, dir) => ({ ...read(dir), ino: "1" }), /\(another folder\); it stays/],
    "no answer": [() => undefined, /\(another folder\); it stays/],
  };
  for (const [name, [last, cause]] of Object.entries(lastReads)) {
    const { aside, outcome } = setAside(t);
    const bound = realpathSync.native(aside);
    const { read } = mountReader();
    let reads = 0;
    const readMount = (dir) => (dir === bound && ++reads > 1 ? last(read, dir) : read(dir));
    const result = await trashWith(outcome, { fsApi: chainFs(), readMount });
    assert.equal(reads, 2, `${name}: one read in the access check, one right before the Trash`);
    assert.deepEqual(result.calls, [], name);
    assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], name);
    assert.match(result.lines.at(-1), /changed after its access and mount checks/, name);
    assert.match(result.lines.at(-1), cause, name);
  }
});

test("AC-41: on Linux the last mount read before the Trash passes every check of the access check and names the same mount, or the folder stays out of the Trash", async (t) => {
  const next = (device) => device.replace(/\d+$/, (minor) => String(Number(minor) + 1));
  const plain = (home) => readerTable(["/", "ext4", "30"], [home, "ext4", "31"]);
  const finals = {
    "the same mount": [plain, null],
    "a parent ID that names no record": [(home) => readerTable(["/", "ext4", "30"], [home, "ext4", "31", undefined, "999"]), null],
    "another device on the record": [(home) => (device) => typedMountTable(["/", "ext4", "30", device], [home, "ext4", "31", next(device)]), /its mount cannot be identified \(the device of a folder on the path is not the device of its mount\)/],
    "a network file system": [(home) => readerTable(["/", "ext4", "30"], [home, "nfs", "31"]), /\(another mount\)/],
    "xfs instead of ext4": [(home) => readerTable(["/", "ext4", "30"], [home, "xfs", "31"]), /\(another mount\)/],
    "another mount point above the folder": [(home) => readerTable(["/", "ext4", "30"], [path.dirname(home), "ext4", "31"]), /\(another mount\)/],
    "a mount point below the folder": [(home, bound) => readerTable(["/", "ext4", "30"], [path.join(bound, "inner"), "ext4", "31"]), /its mount cannot be identified \(the mount of a folder on the path cannot be identified\)/],
    "the mount ID twice": [(home) => readerTable(["/", "ext4", "30"], [home, "ext4", "31"], [home, "ext4", "31"]), /names one mount ID twice/],
    "a line in an unknown format": [(home) => (device) => `${plain(home)(device)}31 1 ${device}\n`, /has an unknown format/],
    "no record with the mount ID": [(home) => readerTable(["/", "ext4", "30"], [home, "ext4", "32"]), /the mount of a folder on the path cannot be identified/],
    "no mount table": [() => () => null, /the mount table cannot be read/],
  };
  for (const [name, [finalTable, cause]] of Object.entries(finals)) {
    const { aside, outcome, home } = setAside(t);
    const bound = realpathSync.native(aside);
    const idOf = (dir) => (under(dir, home) ? "31" : "30");
    const first = mountReader(idOf, { table: plain(home) });
    const last = mountReader(idOf, { table: finalTable(home, bound) });
    let reads = 0;
    const readMount = (dir) => (dir === bound && ++reads > 1 ? last.read(dir) : first.read(dir));
    const result = await trashWith(outcome, { fsApi: chainFs(), readMount });
    assert.equal(reads, 2, `${name}: one read in the access check, one right before the Trash`);
    assert.deepEqual(last.calls, [bound], name);
    if (cause === null) {
      assert.deepEqual(result.trashed, [{ path: bound, confirmed: true }], name);
      continue;
    }
    assert.deepEqual(result.calls, [], `${name}: the Trash is not called`);
    assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], name);
    assert.match(result.lines.at(-1), /changed after its access and mount checks/, name);
    assert.match(result.lines.at(-1), cause, name);
  }
});

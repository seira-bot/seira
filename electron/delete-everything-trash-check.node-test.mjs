import assert from "node:assert/strict";
import { existsSync, lstatSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { systemTrashFolders } from "./delete-everything-trash-check.mjs";
import { folder, realFs, statWith } from "./fixtures/delete-everything.mjs";
import { OWNER, USER_SID, aclReader, chainFs, fakeTrashOf, moveInto, mountReader, readerTable, setAside, trashWith } from "./fixtures/delete-everything-trash.mjs";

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
  assert.match(result.lines.at(-1), /\(the folder is still at its new name\)/);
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
  assert.match(result.lines.at(-1), /\(the Trash does not show the folder\)/);
  assert.equal(existsSync(path.join(elsewhere, "bots.json")), true);
});

test("AC-40: a missing, failing or empty Trash reader, or a Trash folder that cannot be listed, does not confirm a folder", async (t) => {
  const readers = {
    "no reader": [null, /no Trash reader/],
    "a reader that throws": [() => { throw new Error("no Trash"); }, /the Trash cannot be found \(no Trash\)/],
    "a reader that rejects": [async () => { throw new Error("no Trash"); }, /the Trash cannot be found \(no Trash\)/],
    "a reader that gives no list": [() => "not a list", /the Trash cannot be found/],
    "a reader with no Trash folder": [() => [], /the Trash does not show the folder/],
    "a Trash folder that is not a path": [() => [null, 7], /the Trash does not show the folder/],
    "a Trash folder that does not exist": [(bound) => [path.join(fakeTrashOf(bound), "missing")], /the Trash does not show the folder/],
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
  assert.match(result.lines.at(-1), /\(its new name cannot be read \(EACCES\)\)/);
});

test("AC-40: the Trash reader gets what the access check proved: the mount on Linux, the user SID on Windows", async (t) => {
  for (const [platform, extra, expected] of [
    ["linux", { fsApi: chainFs() }, { mountId: "1", mountPoint: "/" }],
    ["win32", { readAcl: aclReader().read }, { userSid: USER_SID }],
  ]) {
    const { aside, outcome } = setAside(t);
    const bound = realpathSync.native(aside);
    const seen = [];
    const trashFolders = (folderPath, proof) => {
      seen.push([folderPath, { ...proof }]);
      return [fakeTrashOf(folderPath)];
    };
    const result = await trashWith(outcome, { platform, ...extra, trashFolders });
    assert.deepEqual(seen, [[bound, expected]], platform);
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
  assert.deepEqual(systemTrashFolders({ platform: "darwin", home: "/Users/me", uid: 501, fsApi: unreadable })(bound), ["/Users/me/.Trash"], "a volume that cannot be read");
  const windows = systemTrashFolders({ platform: "win32" });
  assert.deepEqual(windows("D:\\Users\\me\\.deleted-x-seira", { userSid: USER_SID }), [`D:\\$Recycle.Bin\\${USER_SID}`]);
  for (const userSid of [undefined, "", "me", "S-1-x"]) assert.deepEqual(windows("D:\\Users\\me\\.deleted-x-seira", { userSid }), [], `user SID ${userSid}`);
  for (const platform of ["freebsd", "aix", "android"]) assert.deepEqual(systemTrashFolders({ platform })(bound, {}), [], platform);
});

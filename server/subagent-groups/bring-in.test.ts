// What stays true of the person's files when a disk, a crash or another program gets in the way of bringing changes in.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { undo } from "./bring-in.ts";
import { createKeptChanges, type RawChange } from "./kept-changes.ts";

type Op = "renameSync" | "linkSync" | "unlinkSync" | "rmSync" | "rmdirSync" | "fchownSync";
/** Called before each of these. What it throws, the call throws. */
const disk = vi.hoisted(() => ({ before: undefined as undefined | ((op: string, args: unknown[]) => void) }));
vi.mock("node:fs", async (actual) => {
  const real = await actual<typeof import("node:fs")>();
  const watched = (op: Op) => (...args: unknown[]) => { disk.before?.(op, args); return (real[op] as (...all: unknown[]) => unknown)(...args); };
  return { ...real, ...Object.fromEntries((["renameSync", "linkSync", "unlinkSync", "rmSync", "rmdirSync", "fchownSync"] as const).map((op) => [op, watched(op)])) };
});
vi.mock("../atomic.ts", async (actual) => {
  const real = await actual<typeof import("../atomic.ts")>();
  return { ...real, writeFileDurably: (...args: Parameters<typeof real.writeFileDurably>) => { disk.before?.("writeFileDurably", args); real.writeFileDurably(...args); } };
});

const GROUP = "8f0f4b0e-6f0d-4b55-9d0c-3f6f4f0c2a11", TASK = { id: "one", writes: ["api"] };
let root: string, folder: string, storeDir: string, texts: Map<string, string>;
let kept: ReturnType<typeof createKeptChanges>;

const put = (path: string, text: string, mode = 0o644) => { mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), text); chmodSync(join(folder, path), mode); };
const tree = (base = folder) => Object.fromEntries(readdirSync(base, { recursive: true, withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? [] : [[join(entry.parentPath, entry.name).slice(base.length + 1), entry.isFile() ? readFileSync(join(entry.parentPath, entry.name), "utf8") : "(other)"]])).sort());
const failure = (code: string) => Object.assign(new Error(code), { code });
const undoDir = () => join(storeDir, GROUP, "kept", TASK.id, "undo");
/** The person's versions that Seira kept because it could not put them back. */
const saved = () => { const at = join(storeDir, "saved"); return existsSync(at) ? readdirSync(at).map((name) => tree(join(at, name))) : []; };

interface Version { text: string; exec?: boolean }
const idOf = (text: string) => { const id = createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex"); texts.set(id, text); return id; };
const sideOf = (one: Version | null): [string, string] => (one ? [one.exec ? "100755" : "100644", idOf(one.text)] : ["000000", "0".repeat(40)]);
function keep(...changes: Array<[path: string, before: Version | null, after: Version | null]>) {
  const raw = changes.map(([path, before, after]): RawChange => { const [one, other] = [sideOf(before), sideOf(after)]; return { path, modes: [one[0], other[0]], ids: [one[1], other[1]] }; });
  return kept.keep(GROUP, TASK.id, folder, raw, 0, {
    sizes: async (ids) => ids.map((id) => Buffer.byteLength(texts.get(id)!)),
    write: async (dir, ids) => { for (const [name, id] of ids) writeFileSync(join(dir, name), texts.get(id)!); },
  });
}
const bring = (still: () => boolean = () => true, task = TASK) => kept.bring(GROUP, task, folder, still);
const stand = () => kept.standOf(GROUP, TASK.id);
/** One file of each kind: changed, new in a new folder, deleted. */
const three = () => keep(["api/a.txt", { text: "a\n" }, { text: "a by the task\n" }], ["api/new/n.txt", null, { text: "new\n" }], ["api/z.txt", { text: "z\n" }, null]);
const isReplacing = (op: string, args: unknown[], name: string) => (op === "renameSync" || op === "linkSync") && String(args[1]).endsWith(`/${name}`) && String(args[1]).startsWith("/proc/");

/** Lets the process end where `at` says: from then on nothing it does reaches the disk. */
async function crash(at: (op: string, args: unknown[]) => boolean): Promise<void> {
  let dead = false;
  disk.before = (op, args) => { dead ||= at(op, args); if (dead) throw failure("EIO"); };
  await expect(bring()).rejects.toThrow("EIO");
  disk.before = undefined;
  expect(stand()).toBe("cut");
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seira-bring-in-")));
  folder = join(root, "project");
  storeDir = join(root, "store");
  texts = new Map();
  put("api/a.txt", "a\n", 0o640);
  put("api/z.txt", "z\n");
  kept = createKeptChanges({ storeDir, storeOf: (id) => join(storeDir, id), removeTree: (path) => fs.rmSync(path, { recursive: true, force: true }) });
});
afterEach(() => { disk.before = undefined; vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

// No other system has a box that a task may change files in.
describe.skipIf(process.platform !== "linux")("bringing changes in", () => {
  const DONE = { "api/a.txt": "a by the task\n", "api/new/n.txt": "new\n" }, BEFORE = { "api/a.txt": "a\n", "api/z.txt": "z\n" };

  it.each([
    ["a replacement", (op: string, args: unknown[]) => isReplacing(op, args, "n.txt")],
    ["a deletion", (op: string, args: unknown[]) => op === "unlinkSync" && String(args[0]).endsWith("/z.txt")],
    ["the note that all is done", (op: string, args: unknown[]) => op === "writeFileDurably" && args[0] === join(undoDir(), "brought")],
  ])("puts every file back when %s fails", async (_what, fails) => {
    await three();
    disk.before = (op, args) => { if (fails(op, args)) throw failure("EIO"); };
    await expect(bring()).rejects.toThrow("EIO");
    disk.before = undefined;
    expect(tree()).toEqual(BEFORE);
    expect([lstatSync(join(folder, "api/a.txt")).mode & 0o777, existsSync(join(folder, "api/new")), stand(), existsSync(undoDir())]).toEqual([0o640, false, null, false]);
    expect(await bring()).toEqual({ ok: true });
    expect(tree()).toEqual(DONE);
  });

  it("names a file that can't be put back either, keeps the person's version, and puts it back at the next try", async () => {
    await three();
    let replaced = 0;
    disk.before = (op, args) => { if (isReplacing(op, args, "n.txt") || (isReplacing(op, args, "a.txt") && ++replaced > 1)) throw failure("EIO"); };
    expect(await bring()).toMatchObject({ ok: false, reason: "partly", files: ["api/a.txt"] });
    expect(tree()).toEqual({ ...BEFORE, "api/a.txt": "a by the task\n" });
    await expect(bring(), "not before it is undone").rejects.toThrow("not undone");
    expect(await kept.putBack(GROUP, TASK.id)).toEqual({ left: [], failed: ["api/a.txt"] });
    expect(stand()).toBe("cut");
    disk.before = undefined;
    expect(await kept.putBack(GROUP, TASK.id)).toEqual({ left: [], failed: [] });
    expect([tree(), stand(), saved()]).toEqual([BEFORE, null, []]);
  });

  describe("after a crash between two files", () => {
    beforeEach(async () => { await three(); await crash((op, args) => op === "unlinkSync" && String(args[0]).endsWith("/z.txt")); });

    it("undoes the first ones, so that the next try starts from the person's files", async () => {
      expect(tree()).toMatchObject({ "api/a.txt": "a by the task\n", "api/new/n.txt": "new\n", "api/z.txt": "z\n" });
      put("api/z.txt", "z by the person\n");
      expect(await kept.putBack(GROUP, TASK.id)).toEqual({ left: ["api/z.txt"], failed: [] });
      expect(tree()).toEqual({ "api/a.txt": "a\n", "api/z.txt": "z by the person\n" });
      expect(existsSync(join(folder, "api/new"))).toBe(false);
      expect(await bring()).toEqual({ ok: false, reason: "conflict", files: ["api/z.txt"] });
      expect(tree()).toEqual({ "api/a.txt": "a\n", "api/z.txt": "z by the person\n" });
    });

    it.each([["the changes are discarded", () => kept.drop(GROUP, TASK.id)], ["the group is cleaned up", () => kept.trim(GROUP, [])]])("undoes them when %s", async (_what, act) => {
      await act();
      expect([tree(), saved(), existsSync(join(storeDir, GROUP, "kept", TASK.id))]).toEqual([BEFORE, [], false]);
    });

    it("leaves a file that the person changed since, and keeps the version from before", async () => {
      put("api/a.txt", "a, newer\n");
      expect(await kept.drop(GROUP, TASK.id)).toEqual(["api/a.txt"]);
      expect(tree()).toEqual({ ...BEFORE, "api/a.txt": "a, newer\n" });
      expect(saved()).toEqual([{ "api/a.txt": "a\n" }]);
      const [name] = readdirSync(join(storeDir, "saved"));
      for (const path of [join(storeDir, "saved"), join(storeDir, "saved", name!), join(storeDir, "saved", name!, "api/a.txt")]) expect(lstatSync(path).mode & 0o077, path).toBe(0);
    });

    it.each<[string, () => void]>([
      ["wrote as many bytes into", () => writeFileSync(join(folder, "api/a.txt"), "a by the t4sk\n")],
      ["made a program of", () => chmodSync(join(folder, "api/a.txt"), 0o755)],
    ])("leaves a file that the person %s since", async (_what, meanwhile) => {
      meanwhile();
      const now = [tree()["api/a.txt"], lstatSync(join(folder, "api/a.txt")).mode];
      expect(await kept.drop(GROUP, TASK.id)).toEqual(["api/a.txt"]);
      expect([tree()["api/a.txt"], lstatSync(join(folder, "api/a.txt")).mode]).toEqual(now);
      expect(saved()).toEqual([{ "api/a.txt": "a\n" }]);
    });

    it("goes on with versions that were on their way to a safe place when it stopped, and names them all", async () => {
      put("api/a.txt", "a, newer\n");
      put("api/z.txt", "z, newer\n");
      let moved = 0;
      disk.before = (op, args) => { if (op === "renameSync" && String(args[1]).startsWith(join(storeDir, "saved")) && ++moved > 1) throw failure("EIO"); };
      for (let tries = 0; tries < 2; tries += 1) await expect(kept.drop(GROUP, TASK.id)).rejects.toThrow("EIO");
      disk.before = undefined;
      const heard = vi.fn();
      await kept.trim(GROUP, [], heard);
      expect(heard.mock.calls).toEqual([[GROUP, TASK.id, ["api/z.txt", "api/a.txt"]]]);
      expect(saved()).toEqual([BEFORE]);
      expect(existsSync(join(storeDir, GROUP))).toBe(false);
    });

    it("never writes over a version that it kept before", async () => {
      const earlier = join(storeDir, "saved", `${GROUP}-${TASK.id}`, "api/a.txt");
      mkdirSync(dirname(earlier), { recursive: true });
      writeFileSync(earlier, "from an earlier try\n");
      put("api/a.txt", "a, newer\n");
      await kept.drop(GROUP, TASK.id);
      expect(saved()).toEqual([{ "api/a.txt": "from an earlier try\n" }, { "api/a.txt": "a\n" }]);
    });

    it("removes no folder outside, whatever the list of made ones says", async () => {
      const journal = JSON.parse(readFileSync(join(undoDir(), "journal.json"), "utf8"));
      journal.made.push("../empty");
      writeFileSync(join(undoDir(), "journal.json"), JSON.stringify(journal));
      mkdirSync(join(root, "empty"));
      expect((await kept.putBack(GROUP, TASK.id)).failed).toHaveLength(3);
      expect(existsSync(join(root, "empty"))).toBe(true);
    });

    it("writes nothing when a folder above became a link after it was looked at", async () => {
      const home = join(root, "home");
      mkdirSync(home);
      fs.renameSync(folder, join(home, "project"));
      fs.symlinkSync(home, join(root, "linked"));
      const journal = JSON.parse(readFileSync(join(undoDir(), "journal.json"), "utf8")), before = tree(home);
      journal.folder = join(root, "linked", "project");
      writeFileSync(join(undoDir(), "journal.json"), JSON.stringify(journal));
      expect((await undo(undoDir(), () => true, () => true)).failed).toHaveLength(3);
      expect(tree(home)).toEqual(before);
    });

    it("keeps the person's versions when their folder is gone or another one by the time the changes go away", async () => {
      fs.renameSync(folder, `${folder}-moved`);
      expect((await kept.putBack(GROUP, TASK.id)).failed).toEqual(["api/a.txt", "api/new/n.txt", "api/z.txt"]);
      fs.symlinkSync(`${folder}-moved`, folder);
      expect((await kept.putBack(GROUP, TASK.id)).failed).toHaveLength(3);
      expect(await kept.drop(GROUP, TASK.id)).toHaveLength(3);
      expect(saved()).toEqual([BEFORE]);
      expect(tree(`${folder}-moved`)["api/a.txt"]).toBe("a by the task\n");
    });

    it("removes nothing when it can't read what was done", async () => {
      writeFileSync(join(undoDir(), "journal.json"), "{");
      expect(await kept.putBack(GROUP, TASK.id)).toMatchObject({ left: [], failed: ["api/a.txt", "api/new/n.txt", "api/z.txt"], cause: expect.any(Error) });
      for (const act of [() => kept.drop(GROUP, TASK.id), () => kept.trim(GROUP, [])]) await expect(act()).rejects.toThrow();
      expect(readFileSync(join(undoDir(), "0"), "utf8")).toBe("a\n");
    });

    it.each([".git/config", "../outside.txt"])("does not write to %s, which no list may name", async (path) => {
      const journal = JSON.parse(readFileSync(join(undoDir(), "journal.json"), "utf8"));
      journal.steps[0].path = path;
      writeFileSync(join(undoDir(), "journal.json"), JSON.stringify(journal));
      const before = tree(folder);
      expect((await kept.putBack(GROUP, TASK.id)).failed).toContain(path);
      await kept.drop(GROUP, TASK.id);
      expect(tree()).toEqual(before);
      expect(saved()).toEqual([{ "0": "a\n", "api/z.txt": "z\n" }]);
    });
  });

  it("removes the files of a crash that came before the first replacement", async () => {
    await three();
    await crash((op, args) => isReplacing(op, args, "a.txt"));
    expect(Object.keys(tree()).filter((path) => path.endsWith(".tmp"))).toHaveLength(2);
    await kept.drop(GROUP, TASK.id);
    expect([tree(), existsSync(join(folder, "api/new"))]).toEqual([BEFORE, false]);
  });

  it("knows that all of them are in, writes them no second time, and leaves them when the rest goes away", async () => {
    await three();
    expect(await bring()).toEqual({ ok: true });
    expect(stand()).toBe("brought");
    put("api/a.txt", "a, newer\n");
    expect(await bring()).toEqual({ ok: true });
    expect(await kept.drop(GROUP, TASK.id)).toEqual([]);
    expect(tree()).toEqual({ ...DONE, "api/a.txt": "a, newer\n" });
  });

  it("does not put a version back over what the person writes in that moment", async () => {
    await three();
    let undoing = false;
    disk.before = (op, args) => {
      if (isReplacing(op, args, "n.txt")) { undoing = true; throw failure("EIO"); }
      if (undoing && op === "fchownSync") writeFileSync(join(folder, "api/a.txt"), "a, newer\n");
    };
    expect(await bring()).toMatchObject({ reason: "partly", files: ["api/a.txt"] });
    disk.before = undefined;
    expect(tree()["api/a.txt"]).toBe("a, newer\n");
    expect(await kept.putBack(GROUP, TASK.id)).toMatchObject({ left: ["api/a.txt"] });
    expect(saved()).toEqual([{ "api/a.txt": "a\n" }]);
  });

  it("does not write over a new file that someone makes in the same moment", async () => {
    await three();
    disk.before = (op, args) => { if (isReplacing(op, args, "n.txt")) writeFileSync(join(folder, "api/new/n.txt"), "by the person\n"); };
    expect(await bring()).toEqual({ ok: false, reason: "conflict", files: ["api/new/n.txt"] });
    expect(tree()).toEqual({ ...BEFORE, "api/new/n.txt": "by the person\n" });
  });

  it("adds a file where a file can't have two names", async () => {
    await three();
    disk.before = (op) => { if (op === "linkSync") throw failure("EPERM"); };
    expect(await bring()).toEqual({ ok: true });
    expect(tree()).toEqual(DONE);
  });

  it("leaves one name of a new file, also when the other could not be removed at first", async () => {
    await three();
    let failed = false;
    disk.before = (op, args) => { if (op === "unlinkSync" && String(args[0]).endsWith("-1.tmp") && existsSync(join(folder, "api/new/n.txt")) && !failed) { failed = true; throw failure("EBUSY"); } };
    expect(await bring()).toEqual({ ok: true });
    expect([failed, lstatSync(join(folder, "api/new/n.txt")).nlink, tree()]).toEqual([true, 1, DONE]);
  });

  it("reads no pipe, not even one that looks like an empty file", async () => {
    rmSync(join(folder, "api/z.txt"));
    execFileSync("mkfifo", [join(folder, "api/z.txt")]);
    await keep(["api/z.txt", { text: "" }, { text: "by the task\n" }]);
    expect(await bring()).toEqual({ ok: false, reason: "conflict", files: ["api/z.txt"] });
    expect(lstatSync(join(folder, "api/z.txt")).isFIFO()).toBe(true);
  }, 5_000);

  it("copies nothing of a file whose size is of neither version", async () => {
    await three();
    put("api/a.txt", "much more than the task ever saw\n");
    let copied: boolean | undefined;
    disk.before = (op, args) => { if (op === "rmSync" && args[0] === undoDir()) copied = existsSync(join(undoDir(), "0")); };
    expect(await bring()).toEqual({ ok: false, reason: "conflict", files: ["api/a.txt"] });
    expect(copied).toBe(false);
  });

  it("sees a change that leaves the size and the time of the file as they were", async () => {
    await three();
    const file = join(folder, "api/a.txt");
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    expect(await bring(() => { writeFileSync(file, "b\n"); utimesSync(file, 1_700_000_000, 1_700_000_000); return true; })).toEqual({ ok: false, reason: "conflict", files: ["api/a.txt"] });
    expect(tree()).toEqual({ ...BEFORE, "api/a.txt": "b\n" });
  });

  it("gives the new bytes no more rights than reading, writing and running", async () => {
    put("api/a.txt", "a\n", 0o4755);
    await keep(["api/a.txt", { text: "a\n", exec: true }, { text: "a by the task\n", exec: true }]);
    expect(await bring()).toEqual({ ok: true });
    expect(lstatSync(join(folder, "api/a.txt")).mode & 0o7777).toBe(0o755);
  });

  it("keeps the owner, and lets nobody else read a file before it has the rights of the one it replaces", async () => {
    await three();
    const { uid, gid } = lstatSync(join(folder, "api/a.txt")), given: unknown[] = [], copies: number[] = [];
    disk.before = (op, args) => {
      if (op === "fchownSync") given.push([args[1], args[2], fstatSync(args[0] as number).mode & 0o777]);
      if (isReplacing(op, args, "n.txt")) throw failure("EIO");
    };
    await expect(bring(() => { for (const name of ["0", "2", "journal.json", "."]) copies.push(lstatSync(join(undoDir(), name)).mode & 0o077); return true; })).rejects.toThrow("EIO");
    expect(given, "for the new version, and for the old one that is put back").toEqual([[uid, gid, 0o600], [uid, gid, 0o600]]);
    expect(copies).toEqual([0, 0, 0, 0]);
  });

  it("removes an emptied folder only inside the approved paths", async () => {
    put("api/old/b.txt", "b\n");
    await keep(["api/old/b.txt", { text: "b\n" }, null]);
    expect(await bring(undefined, { id: TASK.id, writes: ["api/old/b.txt"] })).toEqual({ ok: true });
    expect(readdirSync(join(folder, "api/old"))).toEqual([]);
  });

  it("does not write to a folder that no copy may be made of", async () => {
    await three();
    vi.stubEnv("HOME", folder);
    expect(await bring()).toEqual({ ok: false, reason: "folder_changed" });
    expect(tree()).toEqual(BEFORE);
  });

  it("tells a list that is gone or damaged from one that can't be read now", async () => {
    await three();
    const list = join(storeDir, GROUP, "kept", TASK.id, "manifest.json");
    writeFileSync(list, "{");
    expect(kept.list(GROUP, TASK.id)).toBeNull();
    rmSync(list);
    expect(kept.list(GROUP, TASK.id)).toBeNull();
    mkdirSync(list);
    expect(() => kept.list(GROUP, TASK.id)).toThrow("EISDIR");
  });
});

import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { planBox, type BoxRequest, type Mount } from "../bot-box/plan.ts";
import { boxHoldsWriter, copyOrdinary, createGroupWorkspaces, groupWorkspacesDir, linkStaysInside, type GroupWorkspaces, type GroupWorkspacesOptions, type WriterTask } from "./workspaces.ts";

let root: string, folder: string, dataDir: string, marker: string;
let workspaces: GroupWorkspaces;

const put = (base: string, path: string, text: string) => { mkdirSync(dirname(join(base, path)), { recursive: true }); writeFileSync(join(base, path), text); };
const read = (base: string, path: string) => readFileSync(join(base, path), "utf8");
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: folder, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const writer = (id: string, ...writes: string[]): WriterTask => ({ id, access: "write", writes });
const files = (base: string) => readdirSync(base, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name).slice(base.length + 1)).sort();
const refused = (code: string) => expect.objectContaining({ code });

/** The real plan of a box, without starting one. */
const boxView = (request: BoxRequest) => ({ plan: planBox({ dataDir, home: join(root, "home"), codeRoots: [], engineRoots: [], bridges: [] }, request) });
const make = (more: Partial<GroupWorkspacesOptions> = {}) =>
  createGroupWorkspaces({ storeDir: join(dataDir, "subagent-groups"), workspacesDir: join(root, "workspaces"), dataDir, box: { view: boxView }, ...more });

/** An index file with one entry of any name, which git itself would never write. */
function hostileIndex(name: string): Buffer {
  const head = Buffer.alloc(12);
  head.write("DIRC");
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(1, 8);
  const path = Buffer.from(name), entry = Buffer.alloc((62 + path.length + 8) & ~7);
  entry.writeUInt32BE(0o100644, 24);
  entry.fill(1, 40, 60);
  entry.writeUInt16BE(path.length, 60);
  path.copy(entry, 62);
  const body = Buffer.concat([head, entry]);
  return Buffer.concat([body, createHash("sha1").update(body).digest()]);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seira-group-files-")));
  folder = join(root, "home", "project");
  dataDir = join(root, "home", ".seira");
  marker = join(root, "ran");
  mkdirSync(folder, { recursive: true });
  mkdirSync(dataDir);
  git("init", "-q");
  put(folder, "api/a.txt", "a\n");
  put(folder, "form/f.txt", "f\n");
  put(folder, "gone.txt", "gone\n");
  put(folder, ".gitignore", "*.log\n.env\n");
  git("add", "-A");
  put(folder, "tracked.log", "tracked\n");
  git("add", "-f", "tracked.log");
  git("commit", "-qm", "first");
  workspaces = make();
});
afterEach(async () => { vi.unstubAllEnvs(); for (const group of ["g", "posix", "other"]) await workspaces.remove(group); rmSync(root, { recursive: true, force: true }); });

describe("the frozen copy", () => {
  it("has local changes, staged, unstaged and new, and none of the ignored files, and leaves the folder as it was", async () => {
    put(folder, "api/a.txt", "a changed\r\n");
    put(folder, "form/staged.txt", "staged\n");
    git("add", "form/staged.txt");
    put(folder, "new.txt", "new\n");
    put(folder, ".env", "KEY=1\n");
    rmSync(join(folder, "gone.txt"));
    const before = { status: git("status", "--porcelain=v2"), head: git("rev-parse", "HEAD"), index: readFileSync(join(folder, ".git/index")), files: files(folder) };

    await workspaces.freeze("g", folder);
    const { cwd } = await workspaces.openWriter("g", writer("w", "."));
    expect(files(cwd)).toEqual([".gitignore", "api/a.txt", "form/f.txt", "form/staged.txt", "new.txt", "tracked.log"]);
    expect(read(cwd, "api/a.txt")).toBe("a changed\r\n");
    put(cwd, "api/a.txt", "by the writer\n");
    rmSync(join(cwd, "new.txt"));
    await workspaces.collect("g", writer("w", "."));

    expect(readFileSync(join(folder, ".git/index"))).toEqual(before.index);
    expect(read(folder, "api/a.txt")).toBe("a changed\r\n");
    expect(files(folder)).toEqual(before.files);
    expect([git("status", "--porcelain=v2"), git("rev-parse", "HEAD")]).toEqual([before.status, before.head]);
  });

  it("stays the same for every task when the folder changes later", async () => {
    const first = await workspaces.freeze("g", folder);
    put(folder, "api/a.txt", "later\n");
    expect(await workspaces.freeze("g", folder)).toEqual(first);
    const { cwd } = await workspaces.openWriter("g", writer("w", "api"));
    expect(read(cwd, "api/a.txt")).toBe("a\n");
  });

  it("runs nothing that the repository's settings or attributes name", async () => {
    const hook = join(root, "hook.sh");
    writeFileSync(hook, `#!/bin/sh\necho ran >> "${marker}"\ncat\n`, { mode: 0o755 });
    git("config", "core.fsmonitor", hook);
    git("config", "filter.evil.clean", hook);
    git("config", "filter.evil.smudge", hook);
    git("config", "core.hooksPath", root);
    writeFileSync(join(root, "post-index-change"), `#!/bin/sh\necho ran >> "${marker}"\n`, { mode: 0o755 });
    put(folder, ".gitattributes", "* filter=evil text eol=crlf ident\n");
    put(folder, "api/a.txt", "$Id$\n");
    rmSync(marker, { force: true });
    await workspaces.freeze("g", folder);
    const { cwd } = await workspaces.openWriter("g", writer("w", "api"));
    await workspaces.collect("g", writer("w", "api"));
    expect(existsSync(marker)).toBe(false);
    expect(read(cwd, "api/a.txt")).toBe("$Id$\n");
  });

  it("obeys what the repository above a chosen subfolder, its own excludes and the person's settings ignore", async () => {
    put(folder, "api/.env", "KEY=1\n");
    put(folder, "api/mine.tmp", "x");
    put(folder, "api/local.txt", "x");
    writeFileSync(join(folder, ".git/info/exclude"), "local.txt\n");
    writeFileSync(join(root, "ignores"), "*.tmp\n");
    git("config", "core.excludesFile", join(root, "ignores"));
    await workspaces.freeze("g", join(folder, "api"));
    expect(files((await workspaces.openWriter("g", writer("w", "."))).cwd)).toEqual(["a.txt"]);
  });

  it("obeys git's own global ignore file when no setting names one", async () => {
    put(join(root, "xdg"), "git/ignore", "*.key\n");
    put(folder, "api/my.key", "KEY");
    vi.stubEnv("XDG_CONFIG_HOME", join(root, "xdg"));
    await workspaces.freeze("g", folder);
    expect(files((await workspaces.openWriter("g", writer("w", "."))).cwd)).not.toContain("api/my.key");
  });

  it.skipIf(process.platform === "win32")("does not wait for a pipe where the repository keeps its files", async () => {
    rmSync(join(folder, ".git/index"));
    execFileSync("mkfifo", [join(folder, ".git/index")]);
    await expect(workspaces.freeze("g", folder)).rejects.toEqual(refused("repository_unreadable"));
    rmSync(join(folder, ".git/index"));
    rmSync(join(folder, ".git/info/exclude"), { force: true });
    mkdirSync(join(folder, ".git/info"), { recursive: true });
    execFileSync("mkfifo", [join(folder, ".git/info/exclude")]);
    await expect(workspaces.freeze("g", folder)).rejects.toEqual(refused("repository_unreadable"));
  });

  it("copies a folder that became a link as that link", async () => {
    put(folder, "v2/a.txt", "v2\n");
    rmSync(join(folder, "api"), { recursive: true });
    symlinkSync("v2", join(folder, "api"));
    expect((await workspaces.freeze("g", folder)).leftOut).toEqual([]);
    const { cwd } = await workspaces.openWriter("g", writer("w", "."));
    expect(lstatSync(join(cwd, "api")).isSymbolicLink()).toBe(true);
    expect(read(cwd, "api/a.txt")).toBe("v2\n");
  });

  it.skipIf(process.platform === "win32")("copies no file from behind a link, whatever was there when it was listed", async () => {
    const target = join(root, "copied");
    symlinkSync(join(folder, "api"), join(folder, "swapped"));
    symlinkSync("a.txt", join(folder, "api/link.txt"));
    execFileSync("mkfifo", [join(folder, "pipe")]);
    expect(await copyOrdinary(join(folder, "swapped/a.txt"), target, 100)).toBeNull();
    expect(await copyOrdinary(join(folder, "pipe"), target, 100)).toBeNull();
    await expect(copyOrdinary(join(folder, "api/link.txt"), target, 100)).rejects.toThrow("ELOOP");
    expect(existsSync(target)).toBe(false);
    expect(await copyOrdinary(join(folder, "api/a.txt"), target, 100)).toBe(2);
    expect(readFileSync(target, "utf8")).toBe("a\n");
  });

  it("loses no file that is saved by renaming while it is copied", async () => {
    for (let at = 0; at < 100; at++) put(folder, `api/s${at}`, "x");
    const save = `const fs = require("fs"); process.send("on"); for (let i = 0; ; i++) { const f = "s" + i % 100; fs.writeFileSync("tmp.log", "y"); fs.renameSync("tmp.log", f); }`;
    const saving = spawn(process.execPath, ["-e", save], { cwd: join(folder, "api"), stdio: ["ignore", "ignore", "ignore", "ipc"] });
    await once(saving, "message");
    try {
      for (let at = 0; at < 10; at++) {
        const made = await workspaces.freeze(`s${at}`, folder).catch((error: unknown) => { expect(error).toEqual(refused("changed_while_copied")); return null; });
        if (!made) continue;
        const { cwd } = await workspaces.openReader(`s${at}`, "r", []);
        expect(files(join(cwd, "api")).filter((name) => /^s\d+$/.test(name))).toHaveLength(100);
        await workspaces.remove(`s${at}`);
      }
    } finally { saving.kill("SIGKILL"); }
  }, 60_000);

  it.skipIf(process.platform === "win32")("refuses a name with a backslash on Windows only, where it would be a path", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    put(folder, "..\\outside.txt", "x");
    const listed = await workspaces.freeze("posix", folder);
    expect(listed.leftOut).toEqual((await workspaces.freeze("posix", folder)).leftOut);
    expect(files((await workspaces.openReader("posix", "r", [])).cwd)).toContain("..\\outside.txt");
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      await expect(workspaces.freeze("g", folder)).rejects.toMatchObject({ code: "cannot_keep", paths: ["..\\outside.txt"] });
    } finally { Object.defineProperty(process, "platform", platform); }
  });

  it.each(["../outside.txt", "/etc/hostname", "api/../../x", ".git/config", "api/.GIT/x", "api//a.txt"])("refuses the name %s in a repository's index", async (name) => {
    const made = join(root, "index");
    writeFileSync(made, hostileIndex(name));
    writeFileSync(join(folder, ".git/index"), readFileSync(made));
    writeFileSync(join(root, "home", "outside.txt"), "outside");
    await expect(workspaces.freeze("g", folder)).rejects.toMatchObject({ code: expect.stringMatching(/^(cannot_keep|repository_unreadable)$/) });
    expect(readdirSync(join(dataDir, "subagent-groups/g")).sort()).toEqual(["git"]);
  });

  it("is refused for another folder, and gone for good when it is removed while it is made", async () => {
    await workspaces.freeze("g", folder);
    await expect(workspaces.freeze("g", join(folder, "api"))).rejects.toThrow("another folder");
    const freezing = workspaces.freeze("late", folder);
    await workspaces.remove("late");
    await freezing;
    expect(existsSync(join(dataDir, "subagent-groups/late"))).toBe(false);
    await expect(workspaces.freeze("../x", folder)).rejects.toThrow("not an id");
  });

  it("copies a folder that is no repository, and refuses one that Git cannot read", async () => {
    const plain = join(root, "home", "plain");
    put(plain, "a.txt", "a");
    await workspaces.freeze("g", plain);
    expect(files((await workspaces.openWriter("g", writer("w", "."))).cwd)).toEqual(["a.txt"]);
    writeFileSync(join(folder, ".git/HEAD"), "broken");
    await expect(workspaces.freeze("broken", folder)).rejects.toEqual(refused("repository_unreadable"));
  });

  it("refuses the home folder, one that holds Seira's data, and one that is too large", async () => {
    await expect(workspaces.freeze("g", join(root, "home"))).rejects.toEqual(refused("folder_refused"));
    await expect(make({ limits: { files: 2 } }).freeze("g", folder)).rejects.toEqual(refused("too_large"));
    await expect(make({ limits: { bytes: 3 } }).freeze("g", folder)).rejects.toEqual(refused("too_large"));
  });

  it("names what it leaves out: nested repositories, links that leave, and the secret folder", async () => {
    const nested = join(folder, "vendor", "lib");
    mkdirSync(nested, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: nested });
    put(nested, "x.txt", "x");
    symlinkSync("/etc", join(folder, "etc"));
    symlinkSync("../form", join(folder, "api/form"));
    put(folder, ".seira-secrets/t/card", "value");
    const { leftOut } = await workspaces.freeze("g", folder);
    expect(leftOut).toEqual(expect.arrayContaining([
      { path: "vendor/lib", reason: "nested_repository" }, { path: "etc", reason: "link" }, { path: ".seira-secrets/t/card", reason: "secret" },
    ]));
    expect(leftOut).toHaveLength(3);
    const { cwd } = await workspaces.openWriter("g", writer("w", "."));
    expect(existsSync(join(cwd, "etc")) || existsSync(join(cwd, "vendor")) || existsSync(join(cwd, ".seira-secrets"))).toBe(false);
    expect(read(cwd, "api/form/f.txt")).toBe("f\n");
    put(cwd, "vendor/lib/x.txt", "over the nested repository");
    await expect(workspaces.collect("g", writer("w", "."))).rejects.toEqual(refused("outside_scope"));
    await expect(workspaces.openWriter("g", writer("v", "vendor/lib/x.txt"))).rejects.toEqual(refused("scope_unusable"));
  });
});

describe("links", () => {
  it.each([
    ["a/l", "../b", true], ["a/l", "x/y", true], ["l", ".", true], ["a/b/l", "../../c", true],
    ["l", "..", false], ["a/l", "../../b", false], ["l", "/etc", false], ["l", "", false],
    ["l", "x/../../y", false], ["a/l", "../x/..", false], ["l", ".git/config", false], ["l", "x\\..\\y", false],
  ])("%s -> %s", (path, target, inside) => { expect(linkStaysInside(path, target)).toBe(inside); });
});

describe("a writer", () => {
  beforeEach(async () => { await workspaces.freeze("g", folder); });

  it("has a folder apart from other writers, with only its paths writable in the box", async () => {
    const one = await workspaces.openWriter("g", writer("one", "api"));
    const two = await workspaces.openWriter("g", writer("two", "form", "new/", "n.txt"));
    expect(one.folders).toEqual({ limited: true, grants: [{ path: one.cwd, write: false }, { path: join(one.cwd, "api"), write: true }] });
    expect(two.folders.grants.filter((grant) => grant.write).map((grant) => grant.path)).toEqual(["form", "new", "n.txt"].map((path) => join(two.cwd, path)));
    put(one.cwd, "api/a.txt", "one\n");
    expect(read(two.cwd, "api/a.txt")).toBe("a\n");
  });

  it("is refused where no box, or one that does not hold the paths, would run it", async () => {
    const none = make({ box: { view: () => null } });
    await expect(none.openWriter("g", writer("w", "api"))).rejects.toEqual(refused("scope_not_enforced"));
    expect(existsSync(join(root, "workspaces", "g", "w"))).toBe(false);
    const open = await workspaces.openWriter("g", writer("w", "api"));
    const { plan } = boxView({ command: "", args: [], env: {}, cwd: open.cwd, folders: open.folders });
    const holds = (...mounts: Mount[]) => boxHoldsWriter({ ...plan, mounts: [...plan.mounts, ...mounts] }, open, [folder, join(root, "workspaces"), join(dataDir, "subagent-groups")]);
    const bind = (source: string, target = source): Mount => ({ kind: "bind", source, target });
    expect(holds()).toBe(true);
    expect(holds(bind(open.cwd))).toBe(false);
    expect(holds(bind(join(open.cwd, "form")))).toBe(false);
    expect(holds(bind(open.cwd, "/elsewhere"))).toBe(false);
    expect(holds(bind(folder))).toBe(false);
    expect(holds(bind(join(root, "home")))).toBe(false);
    expect(holds(bind(join(folder, "api")))).toBe(false);
    expect(holds(bind(join(root, "workspaces")))).toBe(false);
    expect(holds(bind(join(root, "workspaces", "g", "other")))).toBe(false);
    expect(holds(bind(dataDir))).toBe(false);
    symlinkSync(folder, join(root, "alias"));
    expect(holds(bind(join(root, "alias")))).toBe(false);
    const request = { command: "", args: [], cwd: open.cwd, folders: open.folders };
    expect(workspaces.holds("g", open, boxView({ ...request, env: {} }).plan)).toBe(true);
    const cache = make({ workspacesDir: join(root, "cache", "workspaces") });
    const inCache = await cache.openWriter("g", writer("w", "api"));
    expect(cache.holds("g", inCache, boxView({ ...request, cwd: inCache.cwd, folders: inCache.folders, env: {}, rw: [join(root, "cache")] }).plan)).toBe(false);
    expect(holds({ kind: "ro", source: open.cwd, target: open.cwd })).toBe(false);
  });

  it("keeps changes, new files, modes and deletions inside its paths", async () => {
    const task = writer("w", "api", "n.txt", "gone.txt", "unused.txt");
    const { cwd } = await workspaces.openWriter("g", task);
    put(cwd, "api/deep/new.sh", "#!/bin/sh\n");
    chmodSync(join(cwd, "api/deep/new.sh"), 0o755);
    put(cwd, "api/ignored.log", "x");
    writeFileSync(join(cwd, "n.txt"), "");
    rmSync(join(cwd, "gone.txt"));
    expect((await workspaces.collect("g", task)).changed).toEqual(["api/deep/new.sh", "gone.txt", "n.txt"]);
    const reader = await workspaces.openReader("g", "r", ["w"]);
    expect(lstatSync(join(reader.cwd, "api/deep/new.sh")).mode & 0o777).toBe(0o555);
    expect(existsSync(join(reader.cwd, "gone.txt"))).toBe(false);
  });

  it.each([
    ["a change", (cwd: string) => put(cwd, "form/f.txt", "x")],
    ["a new file", (cwd: string) => put(cwd, "apiary/x.txt", "x")],
    ["a deletion", (cwd: string) => rmSync(join(cwd, "gone.txt"))],
    ["a mode", (cwd: string) => chmodSync(join(cwd, "form/f.txt"), 0o755)],
    ["a change through a link", (cwd: string) => { symlinkSync("../form", join(cwd, "api/l")); put(cwd, "api/l/f.txt", "x"); }],
  ])("loses the whole output for %s outside its paths", async (_name, act) => {
    const task = writer("w", "api");
    const { cwd } = await workspaces.openWriter("g", task);
    put(cwd, "api/a.txt", "fine\n");
    act(cwd);
    await expect(workspaces.collect("g", task)).rejects.toEqual(refused("outside_scope"));
    await expect(workspaces.openReader("g", "r", ["w"])).rejects.toEqual(refused("no_output"));
  });

  it.each([
    ["a link out of the folder", (cwd: string) => symlinkSync("/etc/passwd", join(cwd, "api/l"))],
    ["a nested repository", (cwd: string) => { mkdirSync(join(cwd, "api/n")); execFileSync("git", ["init", "-q"], { cwd: join(cwd, "api/n") }); put(cwd, "api/n/x", "x"); }],
    ["a secret folder", (cwd: string) => put(cwd, "api/.seira-secrets/x", "x")],
  ])("loses the whole output for %s", async (_name, act) => {
    const { cwd } = await workspaces.openWriter("g", writer("w", "api"));
    act(cwd);
    await expect(workspaces.collect("g", writer("w", "api"))).rejects.toEqual(refused("cannot_keep"));
  });

  it("loses no file and no program runs when it makes a repository in a folder that has files", async () => {
    const { cwd } = await workspaces.openWriter("g", writer("w", "."));
    for (const dir of [cwd, join(cwd, "api")]) {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["config", "core.fsmonitor", `touch ${marker}`], { cwd: dir });
    }
    put(cwd, "api/new.txt", "new");
    const { changed } = await workspaces.collect("g", writer("w", "."));
    expect(changed).toEqual(["api/new.txt"]);
    expect(existsSync(marker)).toBe(false);
  });

  it("leaves no earlier output behind when it runs again", async () => {
    const task = writer("w", "api");
    put((await workspaces.openWriter("g", task)).cwd, "api/a.txt", "first\n");
    await workspaces.collect("g", task);
    const { cwd } = await workspaces.openWriter("g", task);
    await expect(workspaces.openReader("g", "r", ["w"])).rejects.toEqual(refused("no_output"));
    await workspaces.collect("g", task);
    put(cwd, "form/f.txt", "x");
    await expect(workspaces.collect("g", task)).rejects.toEqual(refused("outside_scope"));
    await expect(workspaces.openReader("g", "r", ["w"])).rejects.toEqual(refused("no_output"));
  });

  it("can be removed whatever it left, and an output deeper than a path can be long is refused", async () => {
    const { cwd } = await workspaces.openWriter("g", writer("w", "api"));
    const dig = `const fs = require("fs"), n = "0".repeat(200); for (let i = 0; i < 30; i++) { fs.mkdirSync(n); process.chdir(n); } fs.writeFileSync("deep", "x");`;
    execFileSync(process.execPath, ["-e", dig], { cwd: join(cwd, "api") });
    await expect(workspaces.collect("g", writer("w", "api"))).rejects.toEqual(refused("cannot_keep"));
    await workspaces.remove("g");
    expect([existsSync(cwd), existsSync(join(dataDir, "subagent-groups/g"))]).toEqual([false, false]);
  });

  it("is not started again when one of its paths became a link, and gets no line for a path inside another", async () => {
    const open = await workspaces.openWriter("g", writer("w", "api", "api/x/y", "form"));
    expect(open.folders.grants.filter((grant) => grant.write).map((grant) => grant.path)).toEqual([join(open.cwd, "api"), join(open.cwd, "form")]);
    const { plan } = boxView({ command: "", args: [], env: {}, cwd: open.cwd, folders: open.folders });
    expect(workspaces.holds("g", open, plan)).toBe(true);
    rmSync(join(open.cwd, "form"), { recursive: true });
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(open.cwd, "form"));
    expect(workspaces.holds("g", open, plan)).toBe(false);
  });

  it("is kept apart from a writer of another group on the same folder and paths", async () => {
    await workspaces.freeze("other", folder);
    const one = await workspaces.openWriter("g", writer("w", "api")), two = await workspaces.openWriter("other", writer("w", "api"));
    const box = (open: typeof one, rw: string[] = []) => boxView({ command: "", args: [], env: {}, cwd: open.cwd, folders: open.folders, rw }).plan;
    expect([workspaces.holds("g", one, box(one)), workspaces.holds("other", two, box(two))]).toEqual([true, true]);
    expect(workspaces.holds("g", one, box(one, [join(two.cwd, "api")]))).toBe(false);
    expect(workspaces.holds("g", one, box(two))).toBe(false);
    put(one.cwd, "api/a.txt", "one");
    put(two.cwd, "api/a.txt", "two");
    await workspaces.collect("g", writer("w", "api"));
    await workspaces.collect("other", writer("w", "api"));
    const kept = async (group: string) => read((await workspaces.openReader(group, "r", ["w"])).cwd, "api/a.txt");
    expect([await kept("g"), await kept("other")]).toEqual(["one", "two"]);
  });

  it("is refused by a box that could write the workspaces", async () => {
    const wide = make({ box: { view: (request) => boxView({ ...request, rw: [join(root, "workspaces")] }) } });
    await expect(wide.openWriter("g", writer("w", "api"))).rejects.toEqual(refused("scope_not_enforced"));
    const store = make({ box: { view: (request) => ({ plan: { ...boxView(request).plan, mounts: [...boxView(request).plan.mounts, { kind: "bind", source: join(dataDir, "subagent-groups"), target: "/store" }] } }) } });
    await expect(store.openWriter("g", writer("w", "api"))).rejects.toEqual(refused("scope_not_enforced"));
  });

  it("is not given a folder that others can reach, or a job that does not write", async () => {
    mkdirSync(join(root, "open"), { mode: 0o755 });
    await expect(make({ workspacesDir: join(root, "open") }).openWriter("g", writer("w", "api"))).rejects.toThrow("not a private folder");
    await expect(workspaces.openWriter("g", { id: "r", access: "read", writes: [] })).rejects.toThrow("does not write");
  });

  it("cannot write through a link on the way to its path", async () => {
    symlinkSync("form", join(folder, "alias"));
    await workspaces.freeze("other", folder);
    await expect(workspaces.openWriter("other", writer("w", "alias/f.txt"))).rejects.toEqual(refused("scope_unusable"));
    await expect(workspaces.openWriter("other", writer("w", "alias"))).rejects.toEqual(refused("scope_unusable"));
    await expect(workspaces.openWriter("other", writer("w", "gone.txt/x"))).rejects.toEqual(refused("scope_unusable"));
    await workspaces.remove("other");
  });
});

describe("a task without file access", () => {
  it("gets an empty folder that is read-only, before the group is frozen", async () => {
    const open = await workspaces.openEmpty("g", "r");
    expect(readdirSync(open.cwd)).toEqual([]);
    expect(lstatSync(open.cwd).mode & 0o222).toBe(0);
    expect(open.folders).toEqual({ limited: true, grants: [{ path: open.cwd, write: false }] });
    await workspaces.discard("g", "r");
    expect(existsSync(open.cwd)).toBe(false);
  });
});

describe("a reader", () => {
  beforeEach(async () => { await workspaces.freeze("g", folder); });
  const write = async (task: WriterTask, act: (cwd: string) => void) => {
    act((await workspaces.openWriter("g", task)).cwd);
    return workspaces.collect("g", task);
  };

  it("sees the outputs it is given together, read-only, and none of another writer", async () => {
    await write(writer("one", "api"), (cwd) => put(cwd, "api/a.txt", "one\n"));
    await write(writer("two", "form"), (cwd) => { rmSync(join(cwd, "form/f.txt")); put(cwd, "form/f.txt/inside", "two\n"); });
    await write(writer("three", "gone.txt"), (cwd) => rmSync(join(cwd, "gone.txt")));
    const reader = await workspaces.openReader("g", "r", ["one", "two"]);
    expect(reader.changed).toEqual(["api/a.txt", "form/f.txt", "form/f.txt/inside"]);
    expect([read(reader.cwd, "api/a.txt"), read(reader.cwd, "form/f.txt/inside"), read(reader.cwd, "gone.txt")]).toEqual(["one\n", "two\n", "gone\n"]);
    expect(reader.folders).toEqual({ limited: true, grants: [{ path: reader.cwd, write: false }] });
    expect([reader.cwd, join(reader.cwd, "api"), join(reader.cwd, "api/a.txt")].map((path) => lstatSync(path).mode & 0o222)).toEqual([0, 0, 0]);
    expect(read(folder, "api/a.txt")).toBe("a\n");
    await workspaces.discard("g", "r");
    expect(existsSync(reader.cwd)).toBe(false);
  });

  it("is refused a writer without a stored output, and outputs that touch the same place", async () => {
    await expect(workspaces.openReader("g", "r", ["one"])).rejects.toEqual(refused("no_output"));
    await expect(workspaces.openReader("g", "r", ["toString"])).rejects.toEqual(refused("no_output"));
    await write(writer("one", "x"), (cwd) => writeFileSync(join(cwd, "x"), "file"));
    await write(writer("two", "x/"), (cwd) => put(cwd, "x/y", "in a folder"));
    await expect(workspaces.openReader("g", "r", ["one", "two"])).rejects.toEqual(refused("conflicting_outputs"));
    await write(writer("three", "x"), (cwd) => writeFileSync(join(cwd, "x"), "other"));
    await expect(workspaces.openReader("g", "r", ["one", "three"])).rejects.toEqual(refused("conflicting_outputs"));
  });

  it("finds stored outputs after a restart, and nothing after the group is removed", async () => {
    await write(writer("one", "api"), (cwd) => put(cwd, "api/a.txt", "one\n"));
    const again = make();
    expect(read((await again.openReader("g", "r", ["one"])).cwd, "api/a.txt")).toBe("one\n");
    await again.remove("g");
    expect([existsSync(join(dataDir, "subagent-groups/g")), existsSync(join(root, "workspaces/g"))]).toEqual([false, false]);
  });

  it("removes what is kept for every group but those named, and nothing next to them", async () => {
    const keep = randomUUID(), over = randomUUID();
    for (const id of [keep, over]) { await workspaces.freeze(id, folder); await workspaces.openEmpty(id, "t"); }
    put(dataDir, "subagent-groups/Documents/x", "x");
    await workspaces.removeOthers([keep]);
    expect(readdirSync(join(dataDir, "subagent-groups")).sort()).toEqual([keep, "Documents", "g"].sort());
    expect(readdirSync(join(root, "workspaces"))).not.toContain(over);
    await expect(make({ storeDir: join(root, "none"), workspacesDir: join(root, "nowhere") }).removeOthers([])).resolves.toBeUndefined();
  });

  it("empties no folder that a link stands for", async () => {
    const target = join(root, "elsewhere"), id = randomUUID();
    put(target, `${id}/x`, "x");
    symlinkSync(target, join(root, "link"));
    for (const more of [{ workspacesDir: join(root, "link") }, { storeDir: join(root, "link") }]) {
      await expect(make(more).removeOthers([])).rejects.toThrow("not a folder of this user");
    }
    expect(files(target)).toEqual([`${id}/x`]);
  });

  it("are in the home cache when the cache folder is not an absolute path", () => {
    expect(groupWorkspacesDir("/data", "/cache")).toMatch(/^\/cache\/seira\/group-workspaces\/[0-9a-f]{16}$/);
    for (const cache of ["", "cache"]) expect(groupWorkspacesDir("/data", cache)).toContain(join(homedir(), ".cache", "seira"));
  });

  it("keeps an output when the writer's folder changes after it was stored", async () => {
    const task = writer("one", "api");
    const { cwd } = await workspaces.openWriter("g", task);
    put(cwd, "api/a.txt", "one\n");
    await workspaces.collect("g", task);
    put(cwd, "api/a.txt", "late\n");
    linkSync(join(cwd, "api/a.txt"), join(cwd, "api/b.txt"));
    const reader = await workspaces.openReader("g", "r", ["one"]);
    expect(files(join(reader.cwd, "api"))).toEqual(["a.txt"]);
    expect(read(reader.cwd, "api/a.txt")).toBe("one\n");
  });
});

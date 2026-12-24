import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { planBox, type BoxRequest } from "../bot-box/plan.ts";
import { bringIn } from "./bring-in.ts";
import { blockedPath } from "./change-paths.ts";
import type { BringResult } from "./kept-changes.ts";
import { createGroupWorkspaces, type GroupWorkspaces, type GroupWorkspacesOptions, type WriterTask } from "./workspaces.ts";

const GROUP = "8f0f4b0e-6f0d-4b55-9d0c-3f6f4f0c2a11";
let root: string, folder: string, dataDir: string;
let workspaces: GroupWorkspaces;

const put = (base: string, path: string, text: string) => { mkdirSync(dirname(join(base, path)), { recursive: true }); writeFileSync(join(base, path), text); };
const read = (path: string, base = folder) => readFileSync(join(base, path), "utf8");
const writer = (id: string, ...writes: string[]): WriterTask => ({ id, access: "write", writes });
/** Every file and link below, with its text, and every empty folder. */
const tree = (base = folder) => Object.fromEntries(readdirSync(base, { recursive: true, withFileTypes: true }).flatMap((entry) => {
  const full = join(entry.parentPath, entry.name), path = full.slice(base.length + 1);
  return entry.isDirectory() ? (readdirSync(full).length ? [] : [[`${path}/`, ""]]) : [[path, entry.isFile() ? readFileSync(full, "utf8") : "(link)"]];
}).sort());
const boxView = (request: BoxRequest) => ({ plan: planBox({ dataDir, home: join(root, "home"), codeRoots: [], engineRoots: [], bridges: [] }, request) });
const make = (more: Partial<GroupWorkspacesOptions> = {}) =>
  createGroupWorkspaces({ storeDir: join(dataDir, "subagent-groups"), workspacesDir: join(root, "workspaces"), dataDir, box: { view: boxView }, ...more });

async function changed(task: WriterTask, change: (cwd: string) => void, group = GROUP) {
  await workspaces.freeze(group, folder);
  const { cwd } = await workspaces.openWriter(group, task);
  change(cwd);
  const { changes } = await workspaces.collect(group, task);
  await workspaces.discard(group, task.id);
  return changes;
}
const bring = (task: WriterTask, still: () => boolean = () => true, into = folder): Promise<BringResult> => workspaces.bring(GROUP, task, into, still);
const manifest = (task: string) => join(dataDir, "subagent-groups", GROUP, "kept", task, "manifest.json");
/** What someone who can write in the data folder could make of the list. */
const forge = (task: string, edit: (kept: any) => void) => { const kept = JSON.parse(readFileSync(manifest(task), "utf8")); edit(kept); writeFileSync(manifest(task), JSON.stringify(kept)); };

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seira-kept-")));
  folder = join(root, "home", "project");
  dataDir = join(root, "home", ".seira");
  mkdirSync(dataDir, { recursive: true });
  put(folder, "api/a.txt", "a\n");
  put(folder, "api/old/b.txt", "b\n");
  put(folder, "api/run.sh", "run\n");
  put(folder, "notes.md", "notes\n");
  workspaces = make();
});
afterEach(async () => { await workspaces.remove(GROUP); rmSync(root, { recursive: true, force: true }); });

it.each<[string, ReturnType<typeof blockedPath>]>([
  ["api/a.txt", null], [".env.example", null], ["a/github.md", null],
  [".git/config", "git"], ["api/.GIT/hooks/x", "git"], [".gitattributes", "git"], ["api/.GitModules", "git"], ["\uff0egit/config", "git"], [".github/workflows/x.yml", "git"],
  ["../a", "name"], ["a/../b", "name"], ["/etc/passwd", "name"], ["a//b", "name"], ["", "name"], [".", "name"], ["a/", "name"], ["a\\b", "name"], ["GIT~1/config", "name"], ["a\u202eb", "name"], [".g\u200cit/config", "name"], ["a. ", "name"], ["nul.txt", "name"],
  [".seira-secrets/key", "name"], [".g\u0131tattributes", "name"],
  [".mcp.json", "engine"], ["api/.MCP.json", "engine"], [".claude/settings.json", "engine"], [".claude/settings.team.json", "engine"], ["api/.Claude/hooks/x.sh", "engine"], [".claude/skills/a/SKILL.md", "engine"], [".agents/skills/a/SKILL.md", "engine"],
  ["\uff0eclaude/settings.json", "engine"], [".codex/config.toml", "engine"], [".gem\u0131ni/settings.json", "engine"], ["opencode.json", "engine"], [".claude", "engine"],
  ["AGENTS.md", null], ["CLAUDE.md", null], ["claude/settings.json", null], [".vscode/settings.json", null], ["package.json", null], [".claude.md", null],
  [".zed/settings.json", "engine"], [".zed/tasks.json", null], [".vscode/mcp.json", "engine"], ["api/.clinerules/hooks/x", "engine"], ["mcp.json.md", null], ["kiro/settings.json", null],
])("says of %j that it is blocked: %s", (path, reason) => { expect(blockedPath(path)).toBe(reason); });

// No other system has a box that a task may change files in.
describe.skipIf(process.platform !== "linux")("the changes that a task leaves", () => {
  const task = writer("one", "api");
  const everything = (cwd: string) => {
    writeFileSync(join(cwd, "api/a.txt"), "by the task\r\n");
    put(cwd, "api/new/deep/n.txt", "new\n");
    put(cwd, "api/tool", "tool\n"); chmodSync(join(cwd, "api/tool"), 0o755);
    chmodSync(join(cwd, "api/run.sh"), 0o755);
    rmSync(join(cwd, "api/old"), { recursive: true });
  };

  it("reach the folder whole once they are brought in: new, changed, deleted, and whether a file can be run", async () => {
    expect(await changed(task, everything)).toEqual({ state: "kept", files: 5 });
    expect(workspaces.changesOf(GROUP, "one")).toEqual([
      { path: "api/a.txt", change: "changed" }, { path: "api/new/deep/n.txt", change: "added" }, { path: "api/old/b.txt", change: "removed" },
      { path: "api/run.sh", change: "changed", runs: true }, { path: "api/tool", change: "added", runs: true },
    ]);
    chmodSync(join(folder, "api/a.txt"), 0o640);
    chmodSync(join(folder, "api/run.sh"), 0o600);
    expect(await bring(task)).toEqual({ ok: true });
    expect(tree()).toEqual({ "api/a.txt": "by the task\r\n", "api/new/deep/n.txt": "new\n", "api/run.sh": "run\n", "api/tool": "tool\n", "notes.md": "notes\n" });
    const mode = (path: string) => lstatSync(join(folder, path)).mode & 0o777;
    expect([mode("api/a.txt"), mode("api/run.sh"), mode("api/tool") & 0o100, mode("api/new/deep/n.txt") & 0o100]).toEqual([0o640, 0o700, 0o100, 0]);
  });

  it("are the only thing that stays of a group that is over, also for the next start of the server", async () => {
    await changed(task, everything);
    await changed(writer("two", "notes.md"), (cwd) => writeFileSync(join(cwd, "notes.md"), "discarded\n"));
    await workspaces.removeOthers([], new Map([[GROUP, ["one"]]]));
    expect(readdirSync(join(dataDir, "subagent-groups", GROUP))).toEqual(["kept"]);
    expect(readdirSync(join(dataDir, "subagent-groups", GROUP, "kept"))).toEqual(["one"]);
    expect(existsSync(join(root, "workspaces", GROUP))).toBe(false);
    workspaces = make();
    expect(await bring(task)).toEqual({ ok: true });
    expect(read("api/a.txt")).toBe("by the task\r\n");
    await workspaces.removeOthers([]);
    expect(readdirSync(join(dataDir, "subagent-groups"))).toEqual([]);
  });

  it("are gone once they are dropped, and none are kept for a task that changed nothing", async () => {
    expect(await changed(writer("none", "notes.md"), () => {})).toBeUndefined();
    expect(workspaces.changesOf(GROUP, "none")).toBeNull();
    await changed(task, everything);
    const before = tree();
    await workspaces.dropChanges(GROUP, "one");
    expect(workspaces.changesOf(GROUP, "one")).toBeNull();
    expect(await bring(task)).toEqual({ ok: false, reason: "gone" });
    expect(tree()).toEqual(before);
  });

  const inTheWay: Array<[string, string[], () => void]> = [
    ["changed", ["api/a.txt"], () => writeFileSync(join(folder, "api/a.txt"), "by the person\n")],
    ["changed to the same length", ["api/a.txt"], () => writeFileSync(join(folder, "api/a.txt"), "z\n")],
    ["was deleted", ["api/a.txt"], () => rmSync(join(folder, "api/a.txt"))],
    ["was made", ["api/new/deep/n.txt"], () => put(folder, "api/new/deep/n.txt", "mine\n")],
    ["that the task deleted changed", ["api/old/b.txt"], () => writeFileSync(join(folder, "api/old/b.txt"), "still needed\n")],
    ["can be run now", ["api/a.txt"], () => chmodSync(join(folder, "api/a.txt"), 0o755)],
    ["became a link", ["api/a.txt"], () => { renameSync(join(folder, "api/a.txt"), join(root, "a.txt")); symlinkSync(join(root, "a.txt"), join(folder, "api/a.txt")); }],
    ["became a folder", ["api/a.txt"], () => { rmSync(join(folder, "api/a.txt")); mkdirSync(join(folder, "api/a.txt")); }],
    ["is behind a link now", ["api/a.txt", "api/new/deep/n.txt", "api/old/b.txt", "api/run.sh", "api/tool"], () => { renameSync(join(folder, "api"), join(root, "api")); symlinkSync(join(root, "api"), join(folder, "api")); }],
    ["and another one changed", ["api/a.txt", "api/run.sh"], () => { for (const path of ["api/a.txt", "api/run.sh"]) writeFileSync(join(folder, path), "by the person\n"); }],
  ];
  it.each(inTheWay)("write nothing at all when a file %s meanwhile, and name it", async (_what, files, meanwhile) => {
    await changed(task, everything);
    meanwhile();
    const before = [tree(), tree(root)];
    expect(await bring(task)).toEqual({ ok: false, reason: "conflict", files });
    expect([tree(), tree(root)]).toEqual(before);
    expect(workspaces.changesOf(GROUP, "one"), "they still wait").toHaveLength(5);
  });

  it.each<[string, () => void, string]>([
    ["is written", () => writeFileSync(join(folder, "api/run.sh"), "by the person\n"), "api/run.sh"],
    ["is made", () => writeFileSync(join(folder, "api/tool"), "mine\n"), "api/tool"],
    ["is behind a link", () => { renameSync(join(folder, "api/old"), join(root, "old")); symlinkSync(join(root, "old"), join(folder, "api/old")); }, "api/old/b.txt"],
  ])("are put back when a later file %s right before it is replaced", async (_what, meanwhile, path) => {
    await changed(task, everything);
    chmodSync(join(folder, "api/a.txt"), 0o640);
    let before = {};
    expect(await bring(task, () => { meanwhile(); before = Object.fromEntries(Object.entries(tree()).filter(([name]) => !name.endsWith(".tmp"))); return true; })).toEqual({ ok: false, reason: "conflict", files: [path] });
    expect(tree()).toEqual(before);
    expect(read("api/a.txt")).toBe("a\n");
    expect(lstatSync(join(folder, "api/a.txt")).mode & 0o777).toBe(0o640);
  });

  it("write nothing for a person who may not any more by the time the files are ready", async () => {
    await changed(task, everything);
    const before = tree();
    expect(await bring(task, () => false)).toEqual({ ok: false, reason: "stopped" });
    expect(tree()).toEqual(before);
  });

  it("go on where a crash cut them, past what is there already and the files that it left", async () => {
    await changed(task, everything);
    writeFileSync(join(folder, "api/a.txt"), "by the task\r\n");
    rmSync(join(folder, "api/old"), { recursive: true });
    symlinkSync(join(root, "elsewhere"), join(folder, `api/.seira-${GROUP}-one-4.tmp`));
    expect(await bring(task)).toEqual({ ok: true });
    expect(tree()).toEqual({ "api/a.txt": "by the task\r\n", "api/new/deep/n.txt": "new\n", "api/run.sh": "run\n", "api/tool": "tool\n", "notes.md": "notes\n" });
    expect(existsSync(join(root, "elsewhere"))).toBe(false);
  });

  it("change a file of its own, not the other names of the same file", async () => {
    linkSync(join(folder, "api/a.txt"), join(root, "other-name"));
    await changed(task, everything);
    expect(await bring(task)).toEqual({ ok: true });
    expect(read("other-name", root)).toBe("a\n");
  });

  it("never include a link, a file of git or a file that took a folder's place, and say so", async () => {
    const all = writer("one", ".");
    await changed(all, (cwd) => {
      symlinkSync("notes.md", join(cwd, "link"));
      rmSync(join(cwd, "api/run.sh")); symlinkSync("a.txt", join(cwd, "api/run.sh"));
      put(cwd, ".gitattributes", "* filter=x\n"); put(cwd, "api/.GitModules", "x\n"); put(cwd, "aux.txt", "x\n");
      rmSync(join(cwd, "api/old"), { recursive: true }); put(cwd, "api/old", "a file now\n");
      writeFileSync(join(cwd, "notes.md"), "more\n");
    });
    expect(workspaces.changesOf(GROUP, "one")).toEqual([
      { path: ".gitattributes", change: "added", blocked: "git" }, { path: "api/.GitModules", change: "added", blocked: "git" },
      { path: "api/old", change: "added", blocked: "replaced" }, { path: "api/old/b.txt", change: "removed", blocked: "replaced" },
      { path: "api/run.sh", change: "changed", blocked: "link" }, { path: "aux.txt", change: "added", blocked: "name" }, { path: "link", change: "added", blocked: "link" },
      { path: "notes.md", change: "changed" },
    ]);
    const before = tree();
    expect(await bring(all)).toEqual({ ok: true });
    expect(tree()).toEqual({ ...before, "notes.md": "more\n" });
  });

  it.each(["notes.md", "../outside.txt", "/tmp/outside.txt", "api/../notes.md", "api/.git/config", "api/.gitattributes", "api/.GIT/hooks/post-checkout"])("are refused whole when the kept list names %s, which nobody approved", async (path) => {
    await changed(task, everything);
    forge("one", (kept) => { Object.assign(kept.changes.find((one: { path: string }) => one.path === "api/tool"), { path }); });
    const before = [tree(), tree(root)];
    await expect(bring(task)).rejects.toThrow("may not be written");
    expect([tree(), tree(root)]).toEqual(before);
  });

  it("are refused when a kept file is not the one that the task made, or is a link", async () => {
    await changed(task, everything);
    const file = join(dirname(manifest("one")), "files", "0"), before = tree();
    writeFileSync(join(root, "secret"), readFileSync(file));
    writeFileSync(file, "by the t4sk\r\n");
    await expect(bring(task)).rejects.toThrow("damaged");
    rmSync(file); symlinkSync(join(root, "secret"), file);
    expect((await bring(task)).ok).toBe(false);
    expect(tree()).toEqual(before);
  });

  it("go only to the folder that was copied", async () => {
    await changed(task, everything);
    const other = join(root, "home", "other");
    put(other, "api/a.txt", "a\n");
    for (const into of [other, join(root, "home", "nowhere")]) expect(await bring(task, undefined, into)).toEqual({ ok: false, reason: "folder_changed" });
    expect(tree(other)).toEqual({ "api/a.txt": "a\n" });
    renameSync(folder, join(root, "home", "moved"));
    symlinkSync(join(root, "home", "moved"), folder);
    expect(await bring(task)).toEqual({ ok: false, reason: "folder_changed" });
  });

  it("write nothing when a folder above became a link after the folder was looked up", async () => {
    renameSync(join(root, "home"), join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(root, "home"));
    const undoDir = join(root, "undo");
    mkdirSync(undoDir);
    const before = tree();
    const { id, size } = { id: "78981922613b2afb6025042ff6bd878ac1994e85", size: 2 };
    expect(await bringIn({ folder, changes: [{ path: "api/a.txt", before: { id, size, exec: false }, after: null }], source: () => "", undoDir, writes: ["api"], key: "k", still: () => true })).toEqual({ ok: false, reason: "conflict", files: ["api/a.txt"] });
    expect(tree()).toEqual(before);
  });

  it("leave out what git ignores, and say how much of it there was", async () => {
    writeFileSync(join(folder, ".gitignore"), "*.log\nout/\n");
    const all = writer("one", ".");
    const ignored = (cwd: string) => { put(cwd, "result.log", "x\n"); put(cwd, "out/page.html", "x\n"); put(cwd, "out/more/page.html", "x\n"); };
    expect(await changed(all, (cwd) => { ignored(cwd); put(cwd, "n.md", "x\n"); })).toEqual({ state: "kept", files: 1, ignored: 2 });
    expect(workspaces.changesOf(GROUP, "one")).toEqual([{ path: "n.md", change: "added" }]);
    expect(await changed(all, ignored)).toEqual({ state: "ignored", files: 2 });
    expect(workspaces.changesOf(GROUP, "one")).toBeNull();
  });

  it("count nothing that Seira itself made: an empty folder or file for the task to write to", async () => {
    writeFileSync(join(folder, ".gitignore"), "*.log\ndist/\n");
    const only = writer("one", "dist/", "out.log");
    expect(await changed(only, () => {})).toBeUndefined();
    expect(await changed(only, (cwd) => put(cwd, "dist/a.js", "x\n"))).toEqual({ state: "ignored", files: 1 });
  });

  it("are not kept above the limits: files or bytes of a task, or room on this server", async () => {
    const grow = (cwd: string) => writeFileSync(join(cwd, "notes.md"), "x".repeat(94));
    const notes = writer("one", "notes.md");
    for (const [keptLimits, state] of [[{ files: 4 }, "not_kept"], [{ files: 5 }, "kept"]] as const) {
      workspaces = make({ keptLimits });
      expect(await changed(task, everything)).toEqual({ state, files: 5 });
    }
    // The old and the new version count: 6 and 94 bytes.
    for (const [keptLimits, state] of [[{ bytes: 99 }, "not_kept"], [{ bytes: 100 }, "kept"]] as const) {
      workspaces = make({ keptLimits });
      expect(await changed(notes, grow)).toEqual({ state, files: 1 });
      expect(workspaces.changesOf(GROUP, "one") === null).toBe(state === "not_kept");
    }
    const other = randomUUID();
    for (const [total, state] of [[199, "no_room"], [200, "kept"]] as const) {
      workspaces = make({ keptLimits: { total } });
      expect(await changed(notes, grow, other)).toEqual({ state, files: 1 });
    }
    await workspaces.remove(other);
  });

  it("can only be read by this user", async () => {
    await changed(task, everything);
    for (const path of [dirname(manifest("one")), join(dirname(manifest("one")), "files"), manifest("one")]) expect(lstatSync(path).mode & 0o077, path).toBe(0);
  });
});

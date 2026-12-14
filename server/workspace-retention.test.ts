import { closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { noteWorkspaceUse, pruneTaskWorkspaces, type PruneThread } from "./workspace-prune.ts";

const DAY = 86_400_000;
const TAG = "Signature: 8a477f597d28d172789f06886806bc55";
const PYC = "__pycache__/app.cpython-312.pyc";

describe.skipIf(process.platform !== "linux")("task cache retention", () => {
  let base: string, root: string, task: string, now: number, idle: PruneThread;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "workspace-retention-"));
    root = join(base, "task-workspaces");
    task = join(root, "bot", "task");
    now = Date.now() + 31 * DAY;
    idle = { activityAt: now - 30 * DAY, busy: false, archived: false };
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  function file(path: string, data = "cache") {
    const target = join(task, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
    return target;
  }
  const run = (thread: () => PruneThread | null = () => idle) =>
    pruneTaskWorkspaces({ root, now: () => now, idleMs: DAY, thread });

  it("removes old generated caches while keeping the projects and the task folder", async () => {
    const keep = [file("app.py"), file("web/package.json"), file("web/package-lock.json"), file("web/.next/server/page.js")];
    const generated = [
      file(PYC),
      file("sub/.pytest_cache/CACHEDIR.TAG", TAG), file("sub/.pytest_cache/v/cache/nodeids"),
      file("sub/.mypy_cache/CACHEDIR.TAG", TAG), file("sub/.mypy_cache/3.12/app.meta.json"),
      file("sub/.ruff_cache/CACHEDIR.TAG", TAG), file("sub/.ruff_cache/0.13.1/123"),
      file("web/.next/cache/webpack/client-production/0.pack.gz"),
      file("web/.npm/_cacache/index-v5/ab/12/" + "c".repeat(60)),
    ];
    const bytes = generated.reduce((sum, path) => sum + readFileSync(path).length, 0);
    expect(await run()).toMatchObject({ cachesRemoved: 6, freedBytes: bytes, removed: [] });
    expect(generated.some(existsSync)).toBe(false);
    expect([...keep, task, join(task, "sub")].every(existsSync)).toBe(true);
    expect(await run()).toMatchObject({ cachesRemoved: 0, freedBytes: 0 });
  });

  it("keeps mixed contents, unverified caches, dependencies, Git worktrees and recovery state", async () => {
    const keep = [
      file(PYC), file("__pycache__/draft.md"), file(".ruff_cache/CACHEDIR.TAG", "not a tag"), file(".ruff_cache/0.13.1/123"),
      file(".cache/data"), file(".npm/config"), file(".next/cache/custom.js"), file(".pytest_cache/v/cache/nodeids"),
      file("repo/.git"), file("repo/" + PYC), file("node_modules/patched.js"), file("node_modules/lib/" + PYC),
      file("tools/python/" + PYC), file(".backups/safety-copy/" + PYC), file(".seira-pruning-abc/" + PYC),
    ];
    mkdirSync(join(task, "clone/.git"), { recursive: true });
    keep.push(file("clone/project/" + PYC));
    expect((await run()).cachesRemoved).toBe(0);
    expect(keep.every(existsSync)).toBe(true);
  });

  it("keeps every cache while the task is busy, unknown, undated or recent, even under low disk pressure", async () => {
    const pyc = file(PYC);
    for (const state of [null, { ...idle, activityAt: null }, { ...idle, busy: true }, { ...idle, activityAt: now - 30 * DAY + 1, archived: true }]) {
      expect((await run(() => state)).cachesRemoved).toBe(0);
      expect(existsSync(pyc)).toBe(true);
    }
  });

  it("keeps a cache after a recent write to its folder or a nested file", async () => {
    const a = file(PYC), b = file("lib/" + PYC);
    const recent = new Date(now - DAY);
    utimesSync(dirname(a), recent, recent);
    utimesSync(b, recent, recent);
    expect((await run()).cachesRemoved).toBe(0);
    expect([a, b].every(existsSync)).toBe(true);
  });

  it("keeps links, linked targets and folders that contain links", async () => {
    const target = file("source"), pyro = file(PYC), other = file("child/" + PYC);
    symlinkSync(target, join(dirname(pyro), "link.cpython-312.pyc"));
    linkSync(target, join(dirname(other), "hard.cpython-312.pyc"));
    const outside = join(base, "outside");
    mkdirSync(join(outside, "__pycache__"), { recursive: true });
    writeFileSync(join(outside, PYC), "outside");
    symlinkSync(outside, join(task, "linked"));
    symlinkSync(root, join(base, "alias"));
    expect((await run()).cachesRemoved).toBe(0);
    expect((await pruneTaskWorkspaces({ root: join(base, "alias"), now: () => now, thread: () => idle })).cachesRemoved).toBe(0);
    expect([target, pyro, other, join(outside, PYC)].every(existsSync)).toBe(true);
  });

  it.each(["busy", "used", "changed", "git", "after-move"])("keeps a cache when the final checks detect %s", async (event) => {
    const pyc = file(PYC);
    let calls = 0;
    const result = await run(() => {
      if (++calls === (event === "after-move" ? 3 : 2)) {
        if (event === "busy" || event === "after-move") return { ...idle, busy: true };
        if (event === "used") noteWorkspaceUse("bot", "task");
        if (event === "changed") file("__pycache__/notes.txt");
        if (event === "git") file(".git");
      }
      return idle;
    });
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(result.cachesRemoved).toBe(0);
    expect(existsSync(pyc)).toBe(true);
  });

  it.each(["notes.txt", "0.pack"])("protects %s written through an open subfolder after the final scan", async (name) => {
    const nested = dirname(file(".next/cache/webpack/client-production/0.pack"));
    const handle = openSync(nested, "r");
    let calls = 0;
    try {
      const result = await run(() => {
        if (++calls === 3) writeFileSync(`/proc/self/fd/${handle}/${name}`, "new content");
        return idle;
      });
      expect(result.cachesRemoved).toBe(0);
      expect(readFileSync(join(nested, name), "utf8")).toBe("new content");
    } finally { closeSync(handle); }
  });

  it("keeps both folders when a writer creates a replacement cache", async () => {
    const original = file(PYC);
    let calls = 0;
    const result = await run(() => {
      if (++calls === 3) file(PYC, "replacement");
      return idle;
    });
    expect(result.cachesRemoved).toBe(0);
    expect(readFileSync(original, "utf8")).toBe("replacement");
    const recovered = readdirSync(task).find((name) => name.startsWith(".seira-cache-recovery-"));
    expect(readFileSync(join(task, recovered!, "app.cpython-312.pyc"), "utf8")).toBe("cache");
  });

  it("refuses a parent swapped for a link before removal", async () => {
    const pyc = file("project/" + PYC);
    let calls = 0;
    await run(() => {
      if (++calls === 2) {
        renameSync(join(task, "project"), join(base, "aside"));
        symlinkSync(join(base, "aside"), join(task, "project"));
      }
      return idle;
    });
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(readFileSync(pyc, "utf8")).toBe("cache");
  });
});

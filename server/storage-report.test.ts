import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// @ts-expect-error the desktop app's module has no types
import { updateDownloadsDir } from "../electron/update-downloads.mjs";
import { insertMessage } from "./message-db.ts";
import { bytesUnder, measureStorage, storageBot, updaterCacheDir, uploadsByThread, type StorageBot } from "./storage-report.ts";

const S1 = "11111111-2222-4333-8444-555555555555";
const S2 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OTHER = "99999999-9999-4999-8999-999999999999";

let root: string;
const file = (path: string, bytes: number) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.alloc(bytes));
};

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "storage-report-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const data = join(root, "data"), claude = join(root, "claude"), codex = join(root, "codex"), pi = join(root, "pi"), updater = join(root, "updater");
  file(join(data, "workspaces", "alpha", "MEMORY.md"), 100);
  file(join(data, "workspaces", "alpha", "skills", "a", "SKILL.md"), 50);
  file(join(data, "workspaces", "alpha--member-pat", "MEMORY.md"), 7);
  file(join(data, "workspaces", "beta", "MEMORY.md"), 3);
  file(join(data, "task-workspaces", "alpha", "t1", "report.pdf"), 1000);
  file(join(data, "task-workspaces", "alpha", "t2", "notes.txt"), 10);
  file(join(data, "checkpoints", "alpha", "k", "snap"), 40);
  file(join(data, "box-uploads", "alpha", "t1", "in.csv"), 20);
  file(join(data, "tool-results", "t1", "result.txt"), 300);
  file(join(data, "tool-results", "t9", "result.txt"), 9000);
  file(join(data, "attachments", "up-1.png"), 400);
  file(join(data, "attachments", "up-unused.png"), 999);
  file(join(data, "tmp", "x"), 5);
  file(join(root, "outside", "big"), 50_000);
  symlinkSync(join(root, "outside"), join(data, "task-workspaces", "alpha", "t1", "linked"));
  file(join(claude, "projects", "-home-project", `${S1}.jsonl`), 2000);
  file(join(claude, "projects", "-home-project", S1, "subagents", "a.jsonl"), 200);
  file(join(claude, "projects", "-home-project", `${OTHER}.jsonl`), 7777);
  file(join(claude, "file-history", S1, "v1"), 30);
  file(join(codex, "sessions", "2026", "12", "01", `rollout-2026-12-01T10-00-00-${S2}.jsonl`), 500);
  file(join(pi, "sessions", "one.jsonl"), 60);
  file(join(root, "elsewhere.jsonl"), 70);
  file(join(updater, "pending", "Seira-setup.exe"), 500);
  file(join(`${updater}.removing`, "x", "installer.exe"), 100);
  return { data, folders: { claude: [claude], codex: [codex], pi: [pi] }, updater, piFile: join(pi, "sessions", "one.jsonl"), strayFile: join(root, "elsewhere.jsonl") };
}

describe("measureStorage", () => {
  it("splits each bot's size into its folder, its conversations' files and its engine sessions, biggest first", async () => {
    const f = fixture();
    const bots: StorageBot[] = [
      { id: "beta", name: "Beta", threadIds: [], sessions: [] },
      { id: "alpha", name: "Alpha", threadIds: ["t1", "t2"], sessions: [S1, S2.toUpperCase(), f.piFile, f.strayFile, S1] },
    ];
    const report = await measureStorage({ dataDir: f.data, engineFolders: () => f.folders, updaterDir: f.updater, uploadsByThread: () => new Map([["t1", new Set(["up-1.png"])], ["t9", new Set(["up-unused.png"])]]) }, bots, 42);
    expect(report).toEqual({
      bots: [
        { botId: "alpha", name: "Alpha", botFolderBytes: 157, threadFilesBytes: 1000 + 10 + 40 + 20 + 300 + 400, engineSessionsBytes: 2000 + 200 + 30 + 500 + 60, totalBytes: 157 + 1770 + 2790 },
        { botId: "beta", name: "Beta", botFolderBytes: 3, threadFilesBytes: 0, engineSessionsBytes: 0, totalBytes: 3 },
      ],
      updaterBytes: 600,
      tmpBytes: 5,
      measuredAt: 42,
    });
    expect(JSON.stringify(report)).not.toContain(root);
  });

  it("reports nothing where nothing is on disk", async () => {
    const report = await measureStorage({ dataDir: join(root, "none"), engineFolders: () => ({ claude: [], codex: [], pi: [] }), uploadsByThread: () => new Map() }, [{ id: "a", name: "A", threadIds: ["t"], sessions: [S1] }], 1);
    expect(report).toEqual({ bots: [{ botId: "a", name: "A", botFolderBytes: 0, threadFilesBytes: 0, engineSessionsBytes: 0, totalBytes: 0 }], updaterBytes: 0, tmpBytes: 0, measuredAt: 1 });
  });

  it("measures no folder outside the data folder for an id that is a path", async () => {
    const f = fixture();
    const report = await measureStorage({ dataDir: f.data, engineFolders: () => f.folders, uploadsByThread: () => new Map([["t1", new Set(["../tmp/x"])]]) }, [{ id: "../outside", name: "X", threadIds: ["../t9"], sessions: [] }, { id: "a", name: "A", threadIds: ["t1"], sessions: [] }], 1);
    expect(report.bots).toEqual([{ botId: "a", name: "A", botFolderBytes: 0, threadFilesBytes: 300, engineSessionsBytes: 0, totalBytes: 300 }]);
  });
});

describe("bytesUnder", () => {
  it("counts a link as nothing and never follows it", async () => {
    file(join(root, "target", "big"), 1000);
    symlinkSync(join(root, "target"), join(root, "link"));
    expect(await bytesUnder(join(root, "link"))).toBe(0);
  });
});

describe("storageBot", () => {
  it("takes the bot's conversations and the sessions recorded or resumed for them", () => {
    const bot = storageBot({ id: "a", name: "A", threadId: "main", resumeCursors: { claude: S1 }, tasks: [{ threadId: "t1", resumeCursors: { codex: S2, other: 3 } }, { threadId: "main" }] }, () => [{ sessionId: OTHER }, { sessionId: S1 }]);
    expect(bot).toEqual({ id: "a", name: "A", threadIds: ["main", "t1"], sessions: [OTHER, S1, S2] });
  });
});

describe("uploadsByThread", () => {
  it("reads the upload names each conversation's messages carry", () => {
    insertMessage("storage-t1", { id: "m1", at: 1, role: "user", kind: "text", text: "see /api/attachments/up-a.png and attachments/up-b.pdf" });
    insertMessage("storage-t2", { id: "m2", at: 2, role: "user", kind: "text", text: "no files" });
    const found = uploadsByThread();
    expect([...found.get("storage-t1") ?? []].sort()).toEqual(["up-a.png", "up-b.pdf"]);
    expect(found.has("storage-t2")).toBe(false);
  });
});

describe("updaterCacheDir", () => {
  it("follows the update cache folder of each platform", () => {
    expect(updaterCacheDir("win32", { LOCALAPPDATA: "C:/Users/p/AppData/Local" }, "/h")).toBe(join("C:/Users/p/AppData/Local", "seira-updater"));
    expect(updaterCacheDir("darwin", {}, "/h")).toBe(join("/h", "Library", "Caches", "seira-updater"));
    expect(updaterCacheDir("linux", { XDG_CACHE_HOME: "/c" }, "/h")).toBe(join("/c", "seira-updater"));
    expect(updaterCacheDir("linux", {}, "/h")).toBe(join("/h", ".cache", "seira-updater"));
  });

  it("is the folder that the desktop app empties", () => {
    for (const [platform, env] of [["win32", { LOCALAPPDATA: "C:/L" }], ["win32", {}], ["darwin", {}], ["linux", {}], ["linux", { XDG_CACHE_HOME: "/c" }]] as const) {
      expect(updateDownloadsDir(platform, env, "/h")).toBe(updaterCacheDir(platform, env, "/h"));
    }
  });
});

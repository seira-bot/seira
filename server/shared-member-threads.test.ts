import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { writeFileAtomic } from "./atomic.ts";
import { SharedMemberThreads } from "./shared-member-threads.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await removeTempDir(dir);
});
const fileIn = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "seira-shared-member-threads-"));
  dirs.push(dir);
  return join(dir, "shared-member-threads.json");
};
const quiet = () => vi.spyOn(console, "warn").mockImplementation(() => {});
const noSpace = () => {
  throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
};

describe("SharedMemberThreads", () => {
  it("keeps each conversation across a restart in a file only this user reads", () => {
    const file = fileIn();
    new SharedMemberThreads(file).add("t-alice");
    const again = new SharedMemberThreads(file);
    expect(again.has("t-alice")).toBe(true);
    expect(again.has("t-bob")).toBe(false);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("starts unloaded from a missing file, and skips an id that cannot name a conversation", () => {
    const file = fileIn();
    expect(new SharedMemberThreads(file).loaded).toBe(false);
    writeFileSync(file, JSON.stringify(["t-alice", "../t-bob", "x".repeat(129)]));
    const read = new SharedMemberThreads(file);
    expect(read.loaded).toBe(true);
    expect(read.has("t-alice")).toBe(true);
    expect(read.has("../t-bob")).toBe(false);
    read.add("../t-carol");
    expect(read.has("../t-carol")).toBe(false);
    expect(read.has("t-dave")).toBe(false);
  });

  it.each([
    ["broken JSON", "{not json"],
    ["a number", "7"],
    ["an object", JSON.stringify({ threads: ["t-alice"] })],
    ["an entry that is not text", JSON.stringify(["t-alice", 7])],
  ])("lists every conversation when the file holds %s, also after a restart", (_label, text) => {
    const file = fileIn();
    writeFileSync(file, text);
    for (const read of [new SharedMemberThreads(file), new SharedMemberThreads(file)]) {
      expect(read.loaded).toBe(true);
      expect(read.has("t-alice")).toBe(true);
      expect(read.has("t-never-listed")).toBe(true);
    }
  });

  it("lists every conversation when the file cannot be read", () => {
    const warn = quiet();
    const file = fileIn();
    mkdirSync(file);
    const read = new SharedMemberThreads(file);
    expect(read.loaded).toBe(true);
    expect(read.has("t-never-listed")).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("lists every conversation when the file cannot be opened", () => {
    if (process.getuid?.() === 0) return;
    quiet();
    const file = fileIn();
    writeFileAtomic(file, JSON.stringify(["t-alice"]) + "\n", { mode: 0o600 });
    chmodSync(file, 0o000);
    try {
      expect(new SharedMemberThreads(file).has("t-never-listed")).toBe(true);
    } finally {
      chmodSync(file, 0o600);
    }
  });

  it("lists every conversation once it reaches its limit, and never drops one to make room, also after a restart", () => {
    const file = fileIn();
    const threads = new SharedMemberThreads(file, 2);
    for (const id of ["t-1", "t-2"]) threads.add(id);
    expect(threads.has("t-9")).toBe(false);
    threads.add("t-3");
    expect(["t-1", "t-2", "t-3", "t-9"].map((id) => threads.has(id))).toEqual([true, true, true, true]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ every: true });
    expect(new SharedMemberThreads(file, 2).has("t-9")).toBe(true);
  });

  it("lists every conversation when a saved file is over its limit, or a seed is", () => {
    const file = fileIn();
    writeFileSync(file, JSON.stringify(["t-1", "t-2", "t-3"]));
    expect(new SharedMemberThreads(file, 2).has("t-9")).toBe(true);
    const seeded = new SharedMemberThreads(fileIn(), 2);
    seeded.seed(["t-1", "t-2", "t-3"]);
    expect(seeded.has("t-9")).toBe(true);
  });

  it("keeps a conversation for this run when a save fails, and removes the file so the next start lists again", () => {
    const warn = quiet();
    const file = fileIn();
    new SharedMemberThreads(file).add("t-old");
    const failing = new SharedMemberThreads(file, undefined, noSpace);
    failing.add("t-alice");
    expect(failing.has("t-alice")).toBe(true);
    expect(failing.has("t-old")).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(new SharedMemberThreads(file).loaded).toBe(false);
  });

  it("saves the whole list again once saving works", () => {
    quiet();
    const file = fileIn();
    let full = true;
    const threads = new SharedMemberThreads(file, undefined, (path, text) => {
      if (full) noSpace();
      writeFileAtomic(path, text, { mode: 0o600 });
    });
    threads.add("t-alice");
    full = false;
    threads.add("t-bob");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(["t-alice", "t-bob"]);
  });
});

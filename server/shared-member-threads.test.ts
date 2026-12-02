import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SharedMemberThreads } from "./shared-member-threads.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await removeTempDir(dir);
});
const fileIn = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "seira-shared-member-threads-"));
  dirs.push(dir);
  return join(dir, "shared-member-threads.json");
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

  it("starts empty from a missing or unreadable file, and skips an id it does not accept", () => {
    const file = fileIn();
    expect(new SharedMemberThreads(file).loaded).toBe(false);
    writeFileSync(file, "{not json");
    expect(new SharedMemberThreads(file).loaded).toBe(false);
    writeFileSync(file, JSON.stringify(["t-alice", "../t-bob", 7, "x".repeat(129)]));
    const read = new SharedMemberThreads(file);
    expect(read.loaded).toBe(true);
    expect(read.has("t-alice")).toBe(true);
    expect(read.has("../t-bob")).toBe(false);
    read.add("../t-carol");
    expect(read.has("../t-carol")).toBe(false);
  });

  it("keeps at most the newest conversations up to its limit", () => {
    const file = fileIn();
    const threads = new SharedMemberThreads(file, 2);
    for (const id of ["t-1", "t-2", "t-3"]) threads.add(id);
    expect(["t-1", "t-2", "t-3"].map((id) => threads.has(id))).toEqual([false, true, true]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(["t-2", "t-3"]);
  });
});

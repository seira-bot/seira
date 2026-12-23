import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createClearBot, type ClearBotDeps } from "./clear-bot.ts";
import { tidyPartials } from "./cloud-send-files.ts";
import { removeAntigravityLeftovers } from "./drivers/antigravity-temp.ts";
import { createFreeTmp } from "./free-tmp.ts";
import { tidyTeamUploads } from "./host/team-files.ts";

const DAY = 24 * 60 * 60 * 1000;
let root: string, data: string;
const file = (path: string, bytes: number, ageMs = 0) => {
  const full = join(data, "tmp", path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, Buffer.alloc(bytes));
  const at = new Date(Date.now() - ageMs);
  utimesSync(full, at, at);
  return full;
};
const alive = new Set([4242]);
const all = () => [
  createClearBot({ dataDir: data } as ClearBotDeps).sweep,
  () => tidyPartials(data), () => tidyTeamUploads(data),
  () => removeAntigravityLeftovers({ dataDir: data, appOnly: true, isAlive: (pid) => alive.has(pid) }),
];

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "free-tmp-")); data = join(root, "data"); mkdirSync(data); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("freeing up temporary files", () => {
  it("deletes what each part of Seira left over, and keeps what running work uses and what it does not know", async () => {
    const sha = "a".repeat(64), old = 2 * DAY;
    const gone = [file("cleared-bots/one/0/MEMORY.md", 10), file(`move-files/${sha}-9.partial`, 20, old), file("move-files/x.placing", 5, old),
      file("team-files-uploads/0123456789abcdef.part", 30, old), file("agy/0123456789ab/_MEI00000fff1/a.dll", 40)];
    const kept = [file(`move-files/${sha}-8.partial`, 1), file("team-files-uploads/fedcba9876543210.part", 2), file("agy/0123456789ab/_MEI000010921/a.dll", 3),
      file("move-files/notes.txt", 4, old), file("something-else/file", 5, old)];
    expect(await createFreeTmp({ dataDir: data, cleanUps: all() })()).toEqual({ freedBytes: 105, leftBytes: 15 });
    for (const path of gone) expect(existsSync(path), path).toBe(false);
    for (const path of kept) expect(existsSync(path), path).toBe(true);
  });

  it("follows no link out of the folder", async () => {
    const outside = join(root, "outside");
    const target = (name: string) => { const path = join(outside, name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "mine"); const at = new Date(Date.now() - 2 * DAY); utimesSync(path, at, at); return path; };
    const theirs = [target("moves/a.partial"), target("uploads/0123456789abcdef.part"), target("cleared/one/file"), target("agy/_MEI00000fff1/a.dll"), target("single")];
    mkdirSync(join(data, "tmp", "agy"), { recursive: true });
    symlinkSync(join(outside, "moves"), join(data, "tmp", "move-files"));
    symlinkSync(join(outside, "uploads"), join(data, "tmp", "team-files-uploads"));
    symlinkSync(join(outside, "cleared"), join(data, "tmp", "cleared-bots"));
    symlinkSync(join(outside, "agy"), join(data, "tmp", "agy", "0123456789ab"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try { expect(await createFreeTmp({ dataDir: data, cleanUps: all() })()).toEqual({ freedBytes: 0, leftBytes: 0 }); } finally { warn.mockRestore(); }
    for (const path of theirs) expect(readFileSync(path, "utf8")).toBe("mine");
    rmSync(join(data, "tmp", "move-files"));
    mkdirSync(join(data, "tmp", "move-files"));
    symlinkSync(join(outside, "single"), join(data, "tmp", "move-files", "b.partial"));
    await tidyPartials(data);
    expect(lstatSync(join(data, "tmp", "move-files", "b.partial")).isSymbolicLink()).toBe(true);
  });

  it("goes on after a part that fails, and runs once for two clicks at once", async () => {
    const lines: string[] = [], ran = vi.fn(async () => { rmSync(join(data, "tmp", "a")); });
    file("a", 8);
    const free = createFreeTmp({ dataDir: data, cleanUps: [async () => { throw new Error("disk trouble"); }, ran], warn: (line) => { lines.push(line); } });
    expect(await Promise.all([free(), free()])).toEqual([{ freedBytes: 8, leftBytes: 0 }, { freedBytes: 8, leftBytes: 0 }]);
    expect(ran).toHaveBeenCalledOnce();
    expect(lines).toEqual(["free up temporary files: disk trouble"]);
  });
});

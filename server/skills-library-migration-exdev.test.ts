import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Every rename fails as it does across two devices, so the archive takes its copy path.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const renameSync = () => {
    throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
  };
  return { ...actual, default: { ...actual, renameSync }, renameSync };
});

const { archiveSkillDirectory } = await import("./skills-library-migration.ts");

const SKILL = "---\nname: shared-skill\ndescription: Reviews a PR the way this team reviews PRs.\n---\n\nDo the thing.\n";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

let scratch: string;
let source: string;
let archive: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "seira-archive-exdev-"));
  source = join(scratch, "skills", "shared-skill");
  archive = join(scratch, "library", "archive", "shared-skill");
  mkdirSync(join(source, "references"), { recursive: true });
  writeFileSync(join(source, "SKILL.md"), SKILL);
  writeFileSync(join(source, "references", "notes.md"), "notes");
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("archiving a skill folder across devices", () => {
  it("removes the source only after the copy matches the reviewed sha256", () => {
    archiveSkillDirectory(source, archive, sha256(SKILL));
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(join(archive, "SKILL.md"), "utf8")).toBe(SKILL);
    expect(readFileSync(join(archive, "references", "notes.md"), "utf8")).toBe("notes");
  });

  it("keeps the source and drops the copy when the copy does not match", () => {
    expect(() => archiveSkillDirectory(source, archive, sha256("another text"))).toThrow("does not match the reviewed sha256");
    expect(readFileSync(join(source, "SKILL.md"), "utf8")).toBe(SKILL);
    expect(existsSync(archive)).toBe(false);
    expect(readdirSync(join(scratch, "library", "archive"))).toEqual([]);
  });
});

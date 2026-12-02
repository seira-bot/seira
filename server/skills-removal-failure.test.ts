import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { installSkill, listSkills, removeSkill } from "./skills.ts";
import { archiveSkillDirectory } from "./skills-library-migration.ts";
import { workspaceDir } from "./workspace.ts";

// Each test picks which saves, renames and deletes fail, and what changes just before or after a rename; every
// other call reaches the real file system.
const fail = vi.hoisted(() => ({
  save: false,
  rename: (_from: string, _to: string): boolean => false,
  rm: (_path: string): boolean => false,
  before: (_from: string): void => {},
  after: (_from: string): void => {},
}));
vi.mock("./skill-manifest-file.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./skill-manifest-file.ts")>();
  const writeManifestFile: typeof actual.writeManifestFile = (path, manifest) => {
    if (fail.save) throw Object.assign(new Error("EIO: injected write failure"), { code: "EIO" });
    actual.writeManifestFile(path, manifest);
  };
  return { ...actual, writeManifestFile };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const renameSync: typeof actual.renameSync = (from, to) => {
    if (fail.rename(String(from), String(to))) throw Object.assign(new Error("EIO: injected rename failure"), { code: "EIO" });
    fail.before(String(from));
    actual.renameSync(from, to);
    fail.after(String(from));
  };
  const rmSync: typeof actual.rmSync = (path, options) => {
    if (fail.rm(String(path))) throw Object.assign(new Error("EACCES: injected delete failure"), { code: "EACCES" });
    actual.rmSync(path, options);
  };
  return { ...actual, default: { ...actual, renameSync, rmSync }, renameSync, rmSync };
});

const SKILL = (name: string) => `---\nname: ${name}\ndescription: Files an expense in the company portal.\n---\n\n# ${name}\n\nDo the thing.\n`;

let bot: string;
const skillFolder = (name: string) => join(workspaceDir(bot), "skills", name);
const manifestFile = () => join(DATA_DIR, "skill-state", bot, "skills.json");
const quarantine = () => join(DATA_DIR, "skill-state", bot, "folder-removal");
const held = () => (existsSync(quarantine())
  ? readdirSync(quarantine()).filter((entry) => !entry.endsWith(".json")).map((entry) => join(quarantine(), entry))
  : []);
const phase = (folder: string) => (JSON.parse(readFileSync(`${folder}.json`, "utf8")) as { phase: string }).phase;
/** Runs `change` once, with the real rename, at the moment the hook fires. */
const once = (match: string, change: () => void) => (from: string) => {
  if (from !== match) return;
  fail.before = () => {};
  fail.after = () => {};
  change();
};
const names = () => listSkills(bot).map((skill) => skill.name);
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  bot = `removal-bot-${Math.random().toString(36).slice(2, 10)}`;
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  fail.save = false;
  fail.rename = () => false;
  fail.rm = () => false;
  fail.before = () => {};
  fail.after = () => {};
  warn.mockRestore();
});

describe("a skill removal that can't save the skill records", () => {
  beforeEach(() => {
    installSkill(bot, "src", [{ path: "SKILL.md", content: SKILL("keep-skill") }]);
  });

  it("puts the folder back and keeps the entry", () => {
    const manifest = readFileSync(manifestFile(), "utf8");
    fail.save = true;

    expect(removeSkill(bot, "keep-skill")).toEqual({ error: expect.stringContaining("could not be saved") });
    expect(readFileSync(manifestFile(), "utf8")).toBe(manifest);
    expect(names()).toEqual(["keep-skill"]);
    expect(readFileSync(join(skillFolder("keep-skill"), "SKILL.md"), "utf8")).toBe(SKILL("keep-skill"));
    expect(held()).toEqual([]);
  });

  it("says so when the folder can't be put back, and keeps it whole", () => {
    fail.save = true;
    fail.rename = (from) => from.startsWith(quarantine());

    expect(removeSkill(bot, "keep-skill")).toEqual({
      error: "skill \"keep-skill\" was not removed, but its folder could not be put back. The server log names where it is kept.",
    });
    expect(names()).toEqual(["keep-skill"]);
    expect(existsSync(skillFolder("keep-skill"))).toBe(false);
    expect(held()).toHaveLength(1);
    expect(readFileSync(join(held()[0]!, "SKILL.md"), "utf8")).toBe(SKILL("keep-skill"));
    expect(phase(held()[0]!)).toBe("held");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(held()[0]!));

    // The record outlives the failure: the next read of the records puts the folder back.
    fail.rename = () => false;
    expect(names()).toEqual(["keep-skill"]);
    expect(readFileSync(join(skillFolder("keep-skill"), "SKILL.md"), "utf8")).toBe(SKILL("keep-skill"));
    expect(existsSync(quarantine()) ? readdirSync(quarantine()) : []).toEqual([]);
  });

  it("keeps the workspace records when the first protected save fails", () => {
    const entries = readFileSync(manifestFile(), "utf8");
    rmSync(join(DATA_DIR, "skill-state", bot), { recursive: true, force: true });
    const legacy = join(workspaceDir(bot), "skills", "skills.json");
    writeFileSync(legacy, entries);
    fail.save = true;

    expect(removeSkill(bot, "keep-skill")).toEqual({ error: expect.stringContaining("could not be saved") });
    expect(readFileSync(legacy, "utf8")).toBe(entries);
    expect(readFileSync(join(skillFolder("keep-skill"), "SKILL.md"), "utf8")).toBe(SKILL("keep-skill"));
  });
});

describe("a skill removal that races a swapped path", () => {
  const changed = "the skill was not removed: the skills folder changed while it was being removed. Nothing was deleted, and the server log names where the moved folder is kept.";
  beforeEach(() => {
    installSkill(bot, "src", [{ path: "SKILL.md", content: SKILL("keep-skill") }]);
  });

  it.each([
    ["the skill folder", () => {
      renameSync(skillFolder("keep-skill"), join(workspaceDir(bot), "original"));
      mkdirSync(skillFolder("keep-skill"));
      writeFileSync(join(skillFolder("keep-skill"), "SKILL.md"), "swapped in");
    }],
    ["the skills folder", () => {
      renameSync(join(workspaceDir(bot), "skills"), join(workspaceDir(bot), "original"));
      mkdirSync(skillFolder("keep-skill"), { recursive: true });
      writeFileSync(join(skillFolder("keep-skill"), "SKILL.md"), "swapped in");
    }],
  ])("keeps what was moved when %s is swapped, and never puts it back or deletes it", (_case, swap) => {
    fail.before = once(skillFolder("keep-skill"), swap);

    expect(removeSkill(bot, "keep-skill")).toEqual({ error: changed });
    expect(names()).toEqual(["keep-skill"]);
    expect(held()).toHaveLength(1);
    expect(phase(held()[0]!)).toBe("stranded");
    expect(readFileSync(join(held()[0]!, "SKILL.md"), "utf8")).toBe("swapped in");
    expect(existsSync(skillFolder("keep-skill"))).toBe(false);
    expect(readdirSync(join(workspaceDir(bot), "original")).length).toBeGreaterThan(0);
  });
});

describe("a skill removal that can't delete the whole folder", () => {
  const partly = (name: string) => ({
    error: `skill "${name}" was removed, but part of its folder could not be deleted. The server log names what is left.`,
  });

  it("reports it for a recorded skill, which stays out of the list and the skills folder", () => {
    installSkill(bot, "src", [{ path: "SKILL.md", content: SKILL("stuck-skill") }]);
    fail.rm = (path) => path.startsWith(quarantine());

    expect(removeSkill(bot, "stuck-skill")).toEqual(partly("stuck-skill"));
    expect(names()).toEqual([]);
    expect(existsSync(skillFolder("stuck-skill"))).toBe(false);
    expect(held()).toHaveLength(1);
    expect(phase(held()[0]!)).toBe("removed");

    // The next read of the records finishes the delete.
    fail.rm = () => false;
    names();
    expect(readdirSync(quarantine())).toEqual([]);
  });

  it("reports it for a leftover folder with no record", () => {
    mkdirSync(skillFolder("stray-skill"), { recursive: true });
    writeFileSync(join(skillFolder("stray-skill"), "SKILL.md"), SKILL("stray-skill"));
    fail.rm = (path) => path.startsWith(quarantine());

    expect(removeSkill(bot, "stray-skill")).toEqual(partly("stray-skill"));
    expect(existsSync(skillFolder("stray-skill"))).toBe(false);
    expect(held()).toHaveLength(1);
  });
});

describe("archiving a skill folder that does not match its review", () => {
  let scratch: string;
  let source: string;
  let archive: string;
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "seira-archive-swap-"));
    source = join(scratch, "skills", "shared-skill");
    archive = join(scratch, "library", "archive", "shared-skill");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "SKILL.md"), SKILL("shared-skill"));
  });
  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("puts the folder back where it was", () => {
    expect(() => archiveSkillDirectory(source, archive, sha256("another text"))).toThrow("does not match the reviewed sha256");
    expect(readFileSync(join(source, "SKILL.md"), "utf8")).toBe(SKILL("shared-skill"));
    expect(readdirSync(join(scratch, "library", "archive"))).toEqual([]);
  });

  it("does not put it back into a skills folder that was replaced", () => {
    fail.after = once(source, () => {
      renameSync(join(scratch, "skills"), join(scratch, "skills-old"));
      mkdirSync(join(scratch, "skills"));
    });
    expect(() => archiveSkillDirectory(source, archive, sha256("another text"))).toThrow("changed while it was archived");
    expect(readdirSync(join(scratch, "skills"))).toEqual([]);
    expect(readFileSync(join(archive, "SKILL.md"), "utf8")).toBe(SKILL("shared-skill"));
  });
});

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { installSkill, listSkills, removeSkill } from "./skills.ts";
import { workspaceDir } from "./workspace.ts";

// Each test picks which saves, renames and deletes fail; every other call reaches the real file system.
const fail = vi.hoisted(() => ({
  save: false,
  rename: (_from: string, _to: string): boolean => false,
  rm: (_path: string): boolean => false,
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
    actual.renameSync(from, to);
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
const held = () => (existsSync(quarantine()) ? readdirSync(quarantine()).map((entry) => join(quarantine(), entry)) : []);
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
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(held()[0]!));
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

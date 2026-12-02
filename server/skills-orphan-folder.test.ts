import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { DAMAGED_SKILL_MANIFEST, writeManifestFile } from "./skill-manifest-file.ts";
import { applyStagedSkillWrite, installSkill, listSkills, orphanSkillFolder, removeSkill, setSkillEnabled, stageSkillWrite } from "./skills.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { workspaceDir } from "./workspace.ts";

const SKILL = (name: string, body = "Do the thing.") =>
  `---\nname: ${name}\ndescription: Files an expense in the company portal.\n---\n\n# ${name}\n\n${body}\n`;
// chmod does not stop root, and Windows has no POSIX modes.
const noPermissions = process.platform === "win32" || process.getuid?.() === 0;
const dirLink = process.platform === "win32" ? "junction" : "dir";

let bot: string;
let scratch: string;
const skillsRoot = () => join(workspaceDir(bot), "skills");
const stateDir = () => join(DATA_DIR, "skill-state", bot);
const leftovers = () => readdirSync(skillsRoot()).filter((entry) => entry.startsWith(".removing-") || entry.startsWith(".install-"));

function orphan(name: string, text = SKILL(name, "Left behind.")): string {
  const directory = join(skillsRoot(), name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "SKILL.md"), text);
  return directory;
}

beforeEach(() => {
  bot = `orphan-bot-${Math.random().toString(36).slice(2, 10)}`;
  scratch = mkdtempSync(join(tmpdir(), "seira-skill-orphan-"));
});
afterEach(async () => {
  await removeTempDir(scratch);
});

describe("a failed skill create", () => {
  it("leaves no folder when its input is refused, and a valid retry applies", () => {
    expect(stageSkillWrite(bot, { action: "create", files: [{ path: "SKILL.md", content: "---\nname: file-expense\n---\n" }] })).toHaveProperty("error");
    expect(stageSkillWrite(bot, {
      action: "create",
      files: [{ path: "SKILL.md", content: SKILL("file-expense") }, { path: "../escape.md", content: "x" }],
    })).toHaveProperty("error");
    const staged = stageSkillWrite(bot, { action: "create", files: [{ path: "SKILL.md", content: SKILL("file-expense") }] });
    if ("error" in staged) throw new Error(staged.error);
    expect(applyStagedSkillWrite(bot, staged.id, { expectedSha256: "0".repeat(64) })).toHaveProperty("error");
    expect(existsSync(join(skillsRoot(), "file-expense"))).toBe(false);
    expect(existsSync(join(workspaceDir(bot), "escape.md"))).toBe(false);

    expect(applyStagedSkillWrite(bot, staged.id, { expectedSha256: staged.sha256 })).toMatchObject({ name: "file-expense", enabled: true });
    expect(readFileSync(join(skillsRoot(), "file-expense", "SKILL.md"), "utf8")).toBe(SKILL("file-expense"));
  });

  it("tells the bot to delete a leftover folder first, and the same create applies after the delete", () => {
    const leftover = orphan("file-expense");
    const staged = stageSkillWrite(bot, { action: "create", files: [{ path: "SKILL.md", content: SKILL("file-expense") }] });
    if ("error" in staged) throw new Error(staged.error);
    expect(applyStagedSkillWrite(bot, staged.id, { expectedSha256: staged.sha256 })).toEqual({
      error: expect.stringContaining("delete skill \"file-expense\" first"),
    });
    expect(orphanSkillFolder(bot, "file-expense")).toEqual({ text: SKILL("file-expense", "Left behind.") });

    expect(removeSkill(bot, "file-expense")).toEqual({ removed: true });
    expect(existsSync(leftover)).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(orphanSkillFolder(bot, "file-expense")).toBeNull();
    expect(applyStagedSkillWrite(bot, staged.id, { expectedSha256: staged.sha256 })).toMatchObject({ name: "file-expense", enabled: true });
    expect(readFileSync(join(leftover, "SKILL.md"), "utf8")).toBe(SKILL("file-expense"));
  });
});

describe("deleting a leftover skill folder", () => {
  it("removes a leftover folder that has no SKILL.md", () => {
    mkdirSync(join(skillsRoot(), "half-made", "references"), { recursive: true });
    expect(orphanSkillFolder(bot, "half-made")).toEqual({ text: null });
    expect(removeSkill(bot, "half-made")).toEqual({ removed: true });
    expect(existsSync(join(skillsRoot(), "half-made"))).toBe(false);
  });

  it("refuses a bad name, a symlink or a file, and leaves every path outside the skills folder alone", () => {
    const outside = join(scratch, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "SKILL.md"), SKILL("linked"));
    mkdirSync(skillsRoot(), { recursive: true });
    symlinkSync(outside, join(skillsRoot(), "linked"), dirLink);
    writeFileSync(join(skillsRoot(), "plain-file"), "not a folder");

    expect(removeSkill(bot, "../outside")).toEqual({ error: "invalid skill name" });
    expect(removeSkill(bot, "linked")).toEqual({ error: expect.stringContaining("real directory") });
    expect(removeSkill(bot, "plain-file")).toEqual({ error: expect.stringContaining("real directory") });
    expect(removeSkill(bot, "never-made")).toEqual({ error: "no imported skill named \"never-made\"" });
    expect(orphanSkillFolder(bot, "../outside")).toBeNull();
    expect(orphanSkillFolder(bot, "linked")).toBeNull();
    expect(orphanSkillFolder(bot, "plain-file")).toBeNull();

    expect(readFileSync(join(outside, "SKILL.md"), "utf8")).toBe(SKILL("linked"));
    expect(existsSync(join(skillsRoot(), "linked"))).toBe(true);
    expect(readFileSync(join(skillsRoot(), "plain-file"), "utf8")).toBe("not a folder");
  });

  it("never removes through a symlinked skills folder", () => {
    const outsideRoot = join(scratch, "outside-root");
    mkdirSync(join(outsideRoot, "victim"), { recursive: true });
    writeFileSync(join(outsideRoot, "victim", "SKILL.md"), SKILL("victim"));
    mkdirSync(workspaceDir(bot), { recursive: true });
    symlinkSync(outsideRoot, skillsRoot(), dirLink);

    expect(removeSkill(bot, "victim")).toEqual({ error: expect.stringContaining("symlink or file") });
    expect(orphanSkillFolder(bot, "victim")).toBeNull();
    expect(readFileSync(join(outsideRoot, "victim", "SKILL.md"), "utf8")).toBe(SKILL("victim"));
  });

  it("leaves a recorded skill to the normal delete", () => {
    installSkill(bot, "src", [{ path: "SKILL.md", content: SKILL("recorded") }]);
    expect(orphanSkillFolder(bot, "recorded")).toBeNull();
    expect(removeSkill(bot, "recorded")).toEqual({ removed: true });
    expect(existsSync(join(skillsRoot(), "recorded"))).toBe(false);
    expect(listSkills(bot)).toEqual([]);
    expect(leftovers()).toEqual([]);
  });
});

describe.skipIf(noPermissions)("a skill delete that fails part-way", () => {
  it("keeps the entry and the folder when the folder can't be moved", () => {
    installSkill(bot, "src", [{ path: "SKILL.md", content: SKILL("stuck-skill") }]);
    chmodSync(skillsRoot(), 0o500);
    try {
      expect(removeSkill(bot, "stuck-skill")).toEqual({ error: "the skill was not removed: the skill folder could not be moved" });
    } finally {
      chmodSync(skillsRoot(), 0o700);
    }
    expect(listSkills(bot).map((skill) => skill.name)).toEqual(["stuck-skill"]);
    expect(readFileSync(join(skillsRoot(), "stuck-skill", "SKILL.md"), "utf8")).toBe(SKILL("stuck-skill"));
  });

  it("puts the folder back and keeps the entry when the manifest can't be saved", () => {
    installSkill(bot, "src", [{ path: "SKILL.md", content: SKILL("keep-skill") }]);
    const manifest = readFileSync(join(stateDir(), "skills.json"), "utf8");
    chmodSync(stateDir(), 0o500);
    try {
      expect(removeSkill(bot, "keep-skill")).toEqual({ error: expect.stringContaining("could not be saved") });
    } finally {
      chmodSync(stateDir(), 0o700);
    }
    expect(readFileSync(join(stateDir(), "skills.json"), "utf8")).toBe(manifest);
    expect(listSkills(bot).map((skill) => skill.name)).toEqual(["keep-skill"]);
    expect(readFileSync(join(skillsRoot(), "keep-skill", "SKILL.md"), "utf8")).toBe(SKILL("keep-skill"));
    expect(leftovers()).toEqual([]);
  });
});

describe("a skill manifest that does not parse", () => {
  it.each([
    ["is not JSON", "not valid JSON"],
    ["has the wrong shape", JSON.stringify({ "kept-skill": { enabled: "yes" } })],
  ])("refuses every change and keeps its bytes when it %s", (_case, damaged) => {
    installSkill(bot, "src", [{ path: "SKILL.md", content: SKILL("kept-skill") }]);
    const path = join(stateDir(), "skills.json");
    writeFileSync(path, damaged);
    orphan("stray-skill");

    expect(installSkill(bot, "src", [{ path: "SKILL.md", content: SKILL("new-skill") }])).toEqual({ error: DAMAGED_SKILL_MANIFEST });
    expect(setSkillEnabled(bot, "kept-skill", true)).toEqual({ error: DAMAGED_SKILL_MANIFEST });
    expect(removeSkill(bot, "kept-skill")).toEqual({ error: DAMAGED_SKILL_MANIFEST });
    expect(removeSkill(bot, "stray-skill")).toEqual({ error: DAMAGED_SKILL_MANIFEST });
    expect(stageSkillWrite(bot, { action: "create", files: [{ path: "SKILL.md", content: SKILL("new-skill") }] })).toEqual({
      error: DAMAGED_SKILL_MANIFEST,
    });
    expect(orphanSkillFolder(bot, "stray-skill")).toBeNull();
    expect(() => writeManifestFile(path, {})).toThrow(DAMAGED_SKILL_MANIFEST);

    expect(readFileSync(path, "utf8")).toBe(damaged);
    expect(existsSync(join(skillsRoot(), "kept-skill", "SKILL.md"))).toBe(true);
    expect(existsSync(join(skillsRoot(), "stray-skill", "SKILL.md"))).toBe(true);
    expect(existsSync(join(skillsRoot(), "new-skill"))).toBe(false);
  });
});

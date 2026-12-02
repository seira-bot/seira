import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { setFolderAside } from "./skill-folder-removal.ts";
import { DAMAGED_SKILL_MANIFEST, UNCHECKED_SKILL_RECORDS, writeManifestFile } from "./skill-manifest-file.ts";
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
const quarantine = () => join(stateDir(), "folder-removal");
const leftovers = () => [
  ...readdirSync(skillsRoot()).filter((entry) => entry.startsWith(".removing-") || entry.startsWith(".install-")),
  ...(existsSync(quarantine()) ? readdirSync(quarantine()) : []),
];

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

describe("a workspace skill manifest from before protected state", () => {
  const legacyPath = () => join(skillsRoot(), "skills.json");
  const legacyEntry = (name: string) => {
    installSkill(bot, "src", [{ path: "SKILL.md", content: SKILL(name) }]);
    const entries = JSON.parse(readFileSync(join(stateDir(), "skills.json"), "utf8")) as Record<string, unknown>;
    rmSync(stateDir(), { recursive: true, force: true });
    return entries;
  };

  it.each([
    ["is not JSON", () => "not valid JSON"],
    ["has the wrong shape", () => JSON.stringify({ "kept-skill": { enabled: "yes" } })],
  ])("keeps every skill folder and refuses every change when it %s", (_case, damaged) => {
    const valid = JSON.stringify(legacyEntry("kept-skill"));
    writeFileSync(legacyPath(), damaged());

    expect(listSkills(bot)).toEqual([]);
    expect(orphanSkillFolder(bot, "kept-skill")).toBeNull();
    expect(removeSkill(bot, "kept-skill")).toEqual({ error: DAMAGED_SKILL_MANIFEST });
    expect(installSkill(bot, "src", [{ path: "SKILL.md", content: SKILL("new-skill") }])).toEqual({ error: DAMAGED_SKILL_MANIFEST });
    expect(readFileSync(legacyPath(), "utf8")).toBe(damaged());
    expect(existsSync(join(stateDir(), "skills.json"))).toBe(false);
    expect(readFileSync(join(skillsRoot(), "kept-skill", "SKILL.md"), "utf8")).toBe(SKILL("kept-skill"));

    // Once the records are restored, they migrate as before: kept, and off until approved again.
    writeFileSync(legacyPath(), valid);
    expect(listSkills(bot)).toMatchObject([{ name: "kept-skill", enabled: false }]);
    expect(existsSync(legacyPath())).toBe(false);
  });

  // A file symlink needs a privilege on Windows.
  it.skipIf(process.platform === "win32")("refuses a symlink in place of the records", () => {
    legacyEntry("kept-skill");
    const elsewhere = join(scratch, "records.json");
    writeFileSync(elsewhere, "{}");
    symlinkSync(elsewhere, legacyPath());

    expect(removeSkill(bot, "kept-skill")).toEqual({ error: DAMAGED_SKILL_MANIFEST });
    expect(existsSync(join(skillsRoot(), "kept-skill"))).toBe(true);
    expect(readFileSync(elsewhere, "utf8")).toBe("{}");
  });

  it("keeps the workspace records when protected state can't be checked", () => {
    const valid = JSON.stringify(legacyEntry("kept-skill"));
    writeFileSync(legacyPath(), valid);
    mkdirSync(join(stateDir(), ".."), { recursive: true });
    writeFileSync(stateDir(), "a file where the state folder goes");
    try {
      expect(removeSkill(bot, "kept-skill")).toEqual({ error: UNCHECKED_SKILL_RECORDS });
      expect(() => writeManifestFile(join(stateDir(), "skills.json"), {})).toThrow(UNCHECKED_SKILL_RECORDS);
      expect(readFileSync(legacyPath(), "utf8")).toBe(valid);
      expect(existsSync(join(skillsRoot(), "kept-skill"))).toBe(true);
    } finally {
      rmSync(stateDir(), { force: true });
    }
  });

  it.skipIf(noPermissions)("keeps the workspace records when the skills folder can't be checked", () => {
    const valid = JSON.stringify(legacyEntry("kept-skill"));
    writeFileSync(legacyPath(), valid);
    chmodSync(workspaceDir(bot), 0o000);
    try {
      expect(removeSkill(bot, "kept-skill")).toEqual({ error: UNCHECKED_SKILL_RECORDS });
      expect(installSkill(bot, "src", [{ path: "SKILL.md", content: SKILL("new-skill") }])).toEqual({ error: UNCHECKED_SKILL_RECORDS });
    } finally {
      chmodSync(workspaceDir(bot), 0o700);
    }
    expect(readFileSync(legacyPath(), "utf8")).toBe(valid);
    expect(existsSync(stateDir())).toBe(false);
  });
});

describe("protected skill records that can't be checked", () => {
  it.skipIf(noPermissions)("refuse every change and keep their bytes and every folder", () => {
    installSkill(bot, "src", [{ path: "SKILL.md", content: SKILL("kept-skill") }]);
    orphan("stray-skill");
    const path = join(stateDir(), "skills.json"), bytes = readFileSync(path, "utf8");
    chmodSync(stateDir(), 0o000);
    try {
      expect(removeSkill(bot, "kept-skill")).toEqual({ error: UNCHECKED_SKILL_RECORDS });
      expect(removeSkill(bot, "stray-skill")).toEqual({ error: UNCHECKED_SKILL_RECORDS });
      expect(setSkillEnabled(bot, "kept-skill", true)).toEqual({ error: UNCHECKED_SKILL_RECORDS });
      expect(installSkill(bot, "src", [{ path: "SKILL.md", content: SKILL("new-skill") }])).toEqual({ error: UNCHECKED_SKILL_RECORDS });
      expect(() => writeManifestFile(path, {})).toThrow(UNCHECKED_SKILL_RECORDS);
    } finally {
      chmodSync(stateDir(), 0o700);
    }
    expect(readFileSync(path, "utf8")).toBe(bytes);
    expect(readFileSync(join(skillsRoot(), "kept-skill", "SKILL.md"), "utf8")).toBe(SKILL("kept-skill"));
    expect(existsSync(join(skillsRoot(), "stray-skill", "SKILL.md"))).toBe(true);
  });
});

describe("a skill folder set aside for removal", () => {
  let root: string;
  let holding: string;
  beforeEach(() => {
    root = join(scratch, "skills");
    holding = join(scratch, "state", "folder-removal");
    mkdirSync(join(root, "doomed"), { recursive: true });
    writeFileSync(join(root, "doomed", "SKILL.md"), SKILL("doomed"));
  });
  const aside = () => {
    const folder = setFolderAside(root, "doomed", holding);
    if (folder.state !== "aside") throw new Error(`not set aside: ${folder.state}`);
    return folder;
  };
  const held = () => readdirSync(holding).filter((entry) => !entry.endsWith(".json")).map((entry) => join(holding, entry));

  it("leaves the skills folder at once and waits outside it", () => {
    aside();
    expect(readdirSync(root)).toEqual([]);
    expect(held()).toHaveLength(1);
    expect(readFileSync(join(held()[0]!, "SKILL.md"), "utf8")).toBe(SKILL("doomed"));
  });

  it("is not put back over a new folder of the same name, and stays whole", () => {
    const folder = aside();
    mkdirSync(join(root, "doomed"));
    expect(folder.restore()).toBe(false);
    expect(readdirSync(join(root, "doomed"))).toEqual([]);
    expect(readFileSync(join(held()[0]!, "SKILL.md"), "utf8")).toBe(SKILL("doomed"));
  });

  it("is not put back into a skills folder that was replaced", () => {
    const folder = aside();
    renameSync(root, `${root}-old`);
    mkdirSync(root);
    expect(folder.restore()).toBe(false);
    expect(readdirSync(root)).toEqual([]);
    expect(held()).toHaveLength(1);
  });

  it("deletes only the folder it moved", () => {
    const folder = aside();
    const [moved] = held();
    renameSync(moved!, join(scratch, "moved"));
    mkdirSync(moved!);
    writeFileSync(join(moved!, "keep.md"), "not the moved folder");
    expect(folder.discard()).toBe(false);
    expect(readFileSync(join(moved!, "keep.md"), "utf8")).toBe("not the moved folder");
  });

  it("reports a clean delete", () => {
    expect(aside().discard()).toBe(true);
    expect(readdirSync(holding)).toEqual([]);
  });

  it("saves a record of where it came from before it moves, and drops it once finished", () => {
    const identity = lstatSync(join(root, "doomed"));
    const folder = aside();
    const [moved] = held();
    expect(JSON.parse(readFileSync(`${moved!}.json`, "utf8"))).toEqual({
      name: "doomed",
      root: { dev: lstatSync(root).dev, ino: lstatSync(root).ino },
      folder: { dev: identity.dev, ino: identity.ino },
      phase: "held",
    });
    expect(folder.restore()).toBe(true);
    expect(readdirSync(holding)).toEqual([]);
    expect(readFileSync(join(root, "doomed", "SKILL.md"), "utf8")).toBe(SKILL("doomed"));
  });

  it.skipIf(noPermissions)("is not moved when the skills folder can't be checked", () => {
    chmodSync(scratch, 0o000);
    try {
      expect(setFolderAside(root, "doomed", holding)).toEqual({ state: "failed", error: "the skill folder can't be checked" });
    } finally {
      chmodSync(scratch, 0o700);
    }
    expect(readFileSync(join(root, "doomed", "SKILL.md"), "utf8")).toBe(SKILL("doomed"));
  });
});

describe("a skill removal that an earlier run left unfinished", () => {
  const identity = (path: string) => ({ dev: lstatSync(path).dev, ino: lstatSync(path).ino });
  const records = () => (existsSync(quarantine()) ? readdirSync(quarantine()).sort() : []);
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  /** What a restart finds: the folder in the protected holding folder, and its record beside it. */
  function leaveHeld(name: string, record: Record<string, unknown> | string): string {
    mkdirSync(quarantine(), { recursive: true });
    const held = join(quarantine(), `held-${name}`);
    const root = identity(skillsRoot());
    renameSync(join(skillsRoot(), name), held);
    const text = typeof record === "string" ? record : JSON.stringify({ name, root, folder: identity(held), phase: "held", ...record });
    writeFileSync(`${held}.json`, text);
    return held;
  }
  const recordedSkill = (name: string) => {
    installSkill(bot, "src", [{ path: "SKILL.md", content: SKILL(name) }]);
    return name;
  };

  it("puts the folder back while its skill is still recorded", () => {
    leaveHeld(recordedSkill("kept-skill"), {});
    expect(listSkills(bot).map((skill) => skill.name)).toEqual(["kept-skill"]);
    expect(readFileSync(join(skillsRoot(), "kept-skill", "SKILL.md"), "utf8")).toBe(SKILL("kept-skill"));
    expect(records()).toEqual([]);
  });

  it("deletes the folder when no skill record claims it", () => {
    orphan("stray-skill");
    leaveHeld("stray-skill", {});
    expect(listSkills(bot)).toEqual([]);
    expect(existsSync(join(skillsRoot(), "stray-skill"))).toBe(false);
    expect(records()).toEqual([]);
  });

  it("only deletes a folder whose delete had started, even when the name is recorded again", () => {
    leaveHeld(recordedSkill("kept-skill"), { phase: "removed" });
    orphan("kept-skill", "a new folder");
    listSkills(bot);
    expect(readFileSync(join(skillsRoot(), "kept-skill", "SKILL.md"), "utf8")).toBe("a new folder");
    expect(records()).toEqual([]);
  });

  it("keeps the folder while a new folder has its name, and logs it once", () => {
    const held = leaveHeld(recordedSkill("kept-skill"), {});
    orphan("kept-skill", "a new folder");
    listSkills(bot);
    listSkills(bot);
    expect(readFileSync(join(skillsRoot(), "kept-skill", "SKILL.md"), "utf8")).toBe("a new folder");
    expect(readFileSync(join(held, "SKILL.md"), "utf8")).toBe(SKILL("kept-skill"));
    expect(warn.mock.calls.filter((call: unknown[]) => String(call[0]).includes(held))).toHaveLength(1);
  });

  it.each([
    ["the held folder is not the recorded one", true, { folder: { dev: 0, ino: 0 } }],
    ["the held folder is not the recorded one", false, { folder: { dev: 0, ino: 0 } }],
    ["the skills folder is not the recorded one", true, { root: { dev: 0, ino: 0 } }],
    ["it was moved while a path was swapped", true, { phase: "stranded" }],
    ["it was moved while a path was swapped", false, { phase: "stranded" }],
    ["its record does not parse", true, "not valid JSON"],
    ["its record does not parse", false, "not valid JSON"],
    ["its record names an invalid skill", false, { name: "../escape" }],
  ] as const)("neither puts back nor deletes the folder when %s (recorded: %s)", (_case, recorded, record) => {
    const name = recorded ? recordedSkill("kept-skill") : "stray-skill";
    if (!recorded) orphan(name);
    const held = leaveHeld(name, typeof record === "string" ? record : { ...record });
    listSkills(bot);
    expect(existsSync(join(skillsRoot(), name))).toBe(false);
    expect(readFileSync(join(held, "SKILL.md"), "utf8")).toBe(recorded ? SKILL(name) : SKILL(name, "Left behind."));
    expect(records()).toEqual([`held-${name}`, `held-${name}.json`]);
  });
});

import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { createClearBot, type ClearBotDeps, type ClearBotRequest } from "./clear-bot.ts";
import { DATA_DIR } from "./config.ts";
import { memoryLayerRecords } from "./host/team-member-left.ts";
import { flushMemoryJournal, journalFile, journalMemoryWrite, readMemoryJournal } from "./memory-journal.ts";
import { indexedMemoryFiles } from "./message-db.ts";
import { moveAside } from "./remove-tree.ts";
import { dropSkillRecords, installSkill, listSkills, setSkillEnabled, skillsSystemPrompt } from "./skills.ts";
import { ensureWorkspace, loadMemory, syncMemoryIndex, workspaceDir } from "./workspace.ts";

const BOT = "scout", ROOM = "scout--room-ops", BOB = "scout--member-p_bob", OTHER = "scout2";
const outside = join(dirname(DATA_DIR), "clear-bot-outside");
const put = (path: string, text = "x".repeat(10)) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };
const skill = (name: string) => `---\nname: ${name}\ndescription: ${name} test skill\n---\nBody of ${name}.\n`;
const own = (...rest: string[]) => join(workspaceDir(BOT), ...rest);
const state = (...rest: string[]) => join(DATA_DIR, "skill-state", BOT, ...rest);
const left = () => { const dir = join(DATA_DIR, "tmp", "cleared-bots"); return existsSync(dir) ? readdirSync(dir) : []; };
const history = { cleared: 2, running: 0, filesLeft: 0, pending: 0, freedBytes: 100 };

beforeEach(() => {
  for (const dir of [DATA_DIR, outside]) rmSync(dir, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
});

async function remember(id: string, text: string) {
  ensureWorkspace(id);
  journalMemoryWrite(id, "memory/notes.md", text, { actor: "person", via: "test" });
  await flushMemoryJournal(id);
  syncMemoryIndex(id);
}
function install(botId: string, name: string) {
  expect(installSkill(botId, "src", [{ path: "SKILL.md", content: skill(name) }])).toMatchObject({ name });
  expect(setSkillEnabled(botId, name, true)).toMatchObject({ enabled: true });
}
function fixture(over: Partial<ClearBotDeps> = {}) {
  const forgot: string[][] = [], warnings: string[] = [];
  const clearing = createClearBot({
    dataDir: DATA_DIR,
    history: { preview: async ({ before }) => ({ threads: 2, running: 0, bytes: 100, before }), clear: async () => history },
    refusal: () => null, records: memoryLayerRecords, settled: flushMemoryJournal, dropSkills: dropSkillRecords,
    forget: (_botId, layers) => { forgot.push([...layers]); },
    warn: (line) => { warnings.push(line); },
    ...over,
  });
  const ask = (more: Partial<ClearBotRequest> = {}): ClearBotRequest => ({ botId: BOT, before: 5, may: () => "yes", mayLayer: () => true, ...more });
  return { clearing, ask, forgot, warnings };
}

describe("clear everything for a bot", () => {
  it("removes memory, its history, room notes and skills, and says what that freed", async () => {
    await remember(BOT, "vendor list\n");
    await remember(ROOM, "room notes\n");
    install(BOT, "code-review");
    const link = own(".claude", "skills", "code-review");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    put(state("staged.json"), "{}");
    const { clearing, ask, forgot } = fixture();

    const preview = await clearing.preview(ask());
    expect(preview).toMatchObject({ threads: 2, before: 5 });
    expect(preview.bytes).toBeGreaterThan(100);
    expect(existsSync(own("memory", "notes.md"))).toBe(true);

    expect(await clearing.clear(ask())).toEqual({ ...history, freedBytes: preview.bytes, memory: "cleared" });
    for (const path of [own("MEMORY.md"), own("memory"), own("skills"), workspaceDir(ROOM), journalFile(BOT), journalFile(ROOM), state("staged.json"), link]) expect(existsSync(path), path).toBe(false);
    expect(() => lstatSync(link)).toThrow();
    expect(readMemoryJournal(BOT)).toEqual([]);
    expect(indexedMemoryFiles(BOT)).toEqual([]);
    expect(indexedMemoryFiles(ROOM)).toEqual([]);
    expect(listSkills(BOT)).toEqual([]);
    expect(skillsSystemPrompt(BOT)).toBe("");
    expect(forgot).toEqual([[BOT, ROOM]]);
    expect(left()).toEqual([]);

    // The bot goes on: new notes and the same skill work as on a new bot.
    ensureWorkspace(BOT);
    expect(loadMemory(BOT)?.text ?? "").not.toContain("vendor");
    install(BOT, "code-review");
    expect(skillsSystemPrompt(BOT)).toContain("code-review");
  });

  it("keeps other files of the bot, its choices for shared skills, its instructions, and other bots", async () => {
    await remember(BOT, "mine\n");
    await remember(OTHER, "theirs\n");
    install(OTHER, "code-review");
    const kept = [own("tools", "server.js"), own(".mcp.json"), own(".claude", "settings.json"), state("imported-skills.json"), state("native-skills.json"), state("library-opt-out.json"),
      join(DATA_DIR, "bots", BOT, "SOUL.md"), join(DATA_DIR, "config.json"), join(DATA_DIR, "attachments", "a.png")].map((path) => put(path, "{}"));
    const { clearing, ask } = fixture();
    expect(await clearing.clear(ask())).toMatchObject({ memory: "cleared" });
    for (const path of [...kept, join(workspaceDir(OTHER), "memory", "notes.md"), journalFile(OTHER)]) expect(existsSync(path), path).toBe(true);
    expect(listSkills(OTHER)).toMatchObject([{ name: "code-review", enabled: true }]);
    expect(indexedMemoryFiles(OTHER).length).toBeGreaterThan(0);
  });

  it("leaves another person's private notes", async () => {
    await remember(BOT, "mine\n");
    await remember(BOB, "Bob's own\n");
    const { clearing, ask, forgot } = fixture();
    expect(await clearing.clear(ask({ mayLayer: (layer) => layer !== BOB }))).toMatchObject({ memory: "cleared" });
    expect(readFileSync(join(workspaceDir(BOB), "memory", "notes.md"), "utf8")).toBe("Bob's own\n");
    expect(existsSync(journalFile(BOB))).toBe(true);
    expect(forgot).toEqual([[BOT]]);
  });

  it("does nothing while the bot works, and keeps the memory when it begins to work meanwhile", async () => {
    await remember(BOT, "mine\n");
    install(BOT, "code-review");
    let asked = 0, cleared = 0;
    const count = { preview: async () => ({ threads: 0, running: 0, bytes: 0, before: 5 }), clear: async () => { cleared++; return history; } };
    const busy = fixture({ history: count, refusal: () => "Scout is working." });
    expect(await busy.clearing.clear(busy.ask())).toEqual({ refused: "Scout is working." });
    expect(cleared).toBe(0);
    for (const free of [1, 2]) {
      asked = 0;
      const later = fixture({ history: count, refusal: () => (asked++ < free ? null : "Scout is working.") });
      expect(await later.clearing.clear(later.ask())).toEqual({ ...history, memory: "kept" });
      expect(later.forgot).toEqual([]);
    }
    expect(existsSync(own("memory", "notes.md"))).toBe(true);
    expect(listSkills(BOT)).toMatchObject([{ enabled: true }]);
    const other = fixture({ history: { ...count, clear: async () => null } });
    expect(await other.clearing.clear(other.ask())).toMatchObject({ refused: expect.stringContaining("already clearing") });
  });

  it("follows no link: a linked notes or skills folder goes as a link, a linked bot folder not at all", async () => {
    put(join(outside, "keep.md"));
    ensureWorkspace(BOT);
    rmSync(own("memory"), { recursive: true });
    symlinkSync(outside, own("memory"));
    symlinkSync(outside, own("skills"));
    const { clearing, ask, warnings } = fixture();
    expect(await clearing.clear(ask())).toMatchObject({ memory: "cleared" });
    expect(() => lstatSync(own("memory"))).toThrow();
    expect(() => lstatSync(own("skills"))).toThrow();
    expect(readFileSync(join(outside, "keep.md"), "utf8")).toBe("xxxxxxxxxx");

    put(join(outside, "MEMORY.md"));
    rmSync(workspaceDir(BOT), { recursive: true });
    symlinkSync(outside, workspaceDir(BOT));
    expect(await clearing.clear(ask())).toMatchObject({ memory: "partly", freedBytes: 100 });
    expect(existsSync(join(outside, "MEMORY.md"))).toBe(true);
    expect(warnings.join()).toContain("not inside the data folder");
  });

  it("makes the change as the owner in one step, and deletes later what a stop left aside", async () => {
    await remember(BOT, "mine\n");
    let during = true;
    const { clearing, ask } = fixture();
    await clearing.clear(ask({ asOwner: (write) => { const result = write(); during = existsSync(own("memory")); return result; } }));
    expect(during).toBe(false);
    put(join(DATA_DIR, "tmp", "cleared-bots", "old", "0", "notes.md"));
    expect(left()).toEqual(["old"]);
    await clearing.sweep();
    expect(left()).toEqual([]);
  });
});

it.each(["linux", "darwin"] as const)("moves a path aside only from inside the root (%s)", (platform) => {
  const into = join(DATA_DIR, "aside");
  put(join(DATA_DIR, "a", "b", "f"));
  put(join(outside, "f"));
  symlinkSync(outside, join(DATA_DIR, "link"));
  expect(moveAside(DATA_DIR, join(DATA_DIR, "a", "none"), into, platform)).toBe(false);
  expect(moveAside(DATA_DIR, join(DATA_DIR, "none", "b"), into, platform)).toBe(false);
  for (const path of [DATA_DIR, outside, join(DATA_DIR, "..", "x"), join(DATA_DIR, "link", "f")]) expect(() => moveAside(DATA_DIR, path, into, platform), path).toThrow("not inside the data folder");
  expect(moveAside(DATA_DIR, join(DATA_DIR, "a", "b"), into, platform)).toBe(true);
  expect(existsSync(join(into, "f"))).toBe(true);
  expect(existsSync(join(outside, "f"))).toBe(true);
});

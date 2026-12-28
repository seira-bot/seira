import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { assertCodexSkillsOff, codexGuestConfigClosed, codexHomeHasInstructions, codexTurnConfigArgs } from "./codex-guest.ts";

const closedFeatures = { shell_tool: false, unified_exec: false, view_image: false, hooks: false, memories: false, apps: false };

describe("codexGuestConfigClosed", () => {
  it("passes a config that took every closer and runs only the mounted servers", () => {
    expect(codexGuestConfigClosed({ features: closedFeatures, notify: [], mcp_servers: { agents: { command: "node" }, files: { enabled: false } } }, new Set(["agents"]))).toBe(true);
    expect(codexGuestConfigClosed({ features: closedFeatures }, new Set())).toBe(true);
  });

  it("refuses this computer's own hooks, memories, apps, notify command or MCP server", () => {
    for (const feature of ["hooks", "memories", "apps"]) {
      expect(codexGuestConfigClosed({ features: { ...closedFeatures, [feature]: true } }, new Set()), feature).toBe(false);
    }
    expect(codexGuestConfigClosed({ features: closedFeatures, notify: ["say", "done"] }, new Set())).toBe(false);
    expect(codexGuestConfigClosed({ features: closedFeatures, mcp_servers: { files: { command: "npx" } } }, new Set(["agents"]))).toBe(false);
    expect(codexGuestConfigClosed({ features: closedFeatures, mcp_servers: null }, new Set())).toBe(false);
    expect(codexGuestConfigClosed({ features: { ...closedFeatures, shell_tool: true } }, new Set())).toBe(false);
  });
});

describe("codexHomeHasInstructions", () => {
  const homes: string[] = [];
  const home = () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-guest-home-"));
    homes.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("finds the instructions Codex reads into every turn from its home folder", () => {
    const codexHome = home();
    expect(codexHomeHasInstructions({ CODEX_HOME: codexHome })).toBe(false);
    writeFileSync(join(codexHome, "AGENTS.md"), "  \n");
    expect(codexHomeHasInstructions({ CODEX_HOME: codexHome })).toBe(false);
    writeFileSync(join(codexHome, "AGENTS.override.md"), "Owner notes.\n");
    expect(codexHomeHasInstructions({ CODEX_HOME: codexHome })).toBe(true);
  });

  it("looks in the home folder's .codex without CODEX_HOME", () => {
    const userHome = home();
    mkdirSync(join(userHome, ".codex"));
    writeFileSync(join(userHome, ".codex", "AGENTS.md"), "Owner notes.\n");
    expect(codexHomeHasInstructions({ HOME: userHome, USERPROFILE: userHome })).toBe(true);
  });
});

const made: string[] = [], closed: string[] = [];
const temporary = () => { const folder = realpathSync(mkdtempSync(join(tmpdir(), "seira-codex-skills-"))); made.push(folder); return folder; };
afterEach(async () => {
  for (const folder of closed.splice(0)) chmodSync(folder, 0o700);
  for (const folder of made.splice(0)) await removeTempDir(folder);
});

const folders = (count: number, path: (n: number) => string) => { for (let n = 0; n < count; n++) mkdirSync(path(n), { recursive: true }); };
function skill(folder: string): string {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), "---\nname: x\ndescription: x.\n---\nSteps.\n");
  return join(folder, "SKILL.md");
}
/** Fills `<home>/.codex/skills` and gives back the files a turn that reads no skill has to switch off. */
const LAYOUTS: Record<string, (root: string) => string[]> = {
  "a skill with its npm packages, one of them with a skill of its own": (root) => {
    folders(300, (n) => join(root, "charts", "node_modules", `package-${n}`, "dist"));
    return [skill(join(root, "charts")), skill(join(root, "charts", "node_modules", "package-7"))];
  },
  "two cloned collections with their Git folders": (root) => ["one", "two"].flatMap((clone) => {
    folders(256, (n) => join(root, clone, ".git", "objects", n.toString(16).padStart(2, "0")));
    return Array.from({ length: 20 }, (_, n) => skill(join(root, clone, "skills", `skill-${n}`)));
  }),
  // Codex reads 2,000 folders, by name: what comes after them is no skill of its, and nothing to wait for here.
  "a link to a project folder with more folders than Codex reads": (root) => {
    const project = temporary();
    folders(2_500, (n) => join(project, `folder-${n}`));
    for (const name of ["a-first", "z-last"]) skill(join(project, name));
    symlinkSync(project, join(root, "project"));
    return [skill(join(root, "plain")), join(root, "project", "a-first", "SKILL.md")];
  },
  // Codex runs as the same account, so it can't read this folder either.
  "a folder this account may not open": (root) => {
    mkdirSync(join(root, "closed"));
    chmodSync(join(root, "closed"), 0o000);
    closed.push(join(root, "closed"));
    return [skill(join(root, "plain"))];
  },
  "a skill six folders down, and one of Codex's own": (root) => [skill(join(root, "1", "2", "3", "4", "5", "6")), skill(join(root, ".system", "imagegen"))],
};

describe.skipIf(process.platform === "win32")("this computer's skills in a Codex turn that reads none", () => {
  it.each(Object.entries(LAYOUTS))("switches off every one of %s", (_layout, fill) => {
    const home = temporary(), root = join(home, ".codex", "skills");
    mkdirSync(root, { recursive: true });
    const expected = fill(root);
    const args = codexTurnConfigArgs({ skillsConfined: true, cwd: home }, { HOME: home, CODEX_HOME: join(home, ".codex") });
    const off = [...args.join(" ").matchAll(/path="([^"]+)",enabled=false/g)].map((rule) => rule[1]!).filter((path) => path.startsWith(home));
    expect(off.sort()).toEqual(expected.sort());
    // Codex adds skills of its own while it starts, after the paths above were read.
    expect(args[args.indexOf("skills.bundled.enabled=false") - 1]).toBe("-c");
  });

  it("switches off the project's too, in both folders Codex reads there and up to the top of the repository", () => {
    const home = temporary(), repo = join(home, "repo"), cwd = join(repo, "packages", "app");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const expected = [repo, cwd].flatMap((level) => [skill(join(level, ".agents", "skills", "standup")), skill(join(level, ".codex", "skills", "deploy"))]);
    skill(join(home, ".codex-elsewhere", "skills", "other"));
    const off = (turn: Parameters<typeof codexTurnConfigArgs>[0]) => [...codexTurnConfigArgs({ cwd, ...turn }, { HOME: home, CODEX_HOME: join(home, ".codex") }).join(" ").matchAll(/path="([^"]+)",enabled=false/g)]
      .map((rule) => rule[1]!).filter((path) => path.startsWith(home));
    expect(off({ skillsConfined: true }).sort()).toEqual(expected.sort());
    // A turn that only works without a shell keeps them: it may be the owner's own.
    expect(off({ guestConfined: true })).toEqual([]);
  });

  it("starts only once Codex itself lists none of them as on", async () => {
    const answer = (...enabled: unknown[]) => async () => ({ data: [{ cwd: "/work", skills: enabled.map((on) => ({ name: "x", enabled: on })), errors: [] }] });
    await expect(assertCodexSkillsOff({ skillsConfined: true }, answer(false, false))).resolves.toBeUndefined();
    await expect(assertCodexSkillsOff({ skillsConfined: true }, answer())).resolves.toBeUndefined();
    for (const list of [answer(false, true), answer(undefined), async () => ({}), async () => { throw new Error("method not found: skills/list"); }]) {
      await expect(assertCodexSkillsOff({ skillsConfined: true, confinedWhy: "Ada uses this server." }, list)).rejects.toThrow(/could not switch this computer's skills off.*Update Codex.*Ada uses this server\.$/);
    }
    // Nobody but the owner reads any other turn, so its Codex isn't asked.
    await expect(assertCodexSkillsOff({ guestConfined: true }, async () => { throw new Error("asked"); })).resolves.toBeUndefined();
  });
});

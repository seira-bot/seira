import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { keepsOwnSetupOut, type SendTurnInput } from "../contracts.ts";
import { codexSkillRoots } from "../imported-skills.ts";
import { deniedNativeSkills } from "../native-skill-choices.ts";
import { nativeProjectSkillFolders } from "../native-skills.ts";
import { resolveThroughLinks } from "../sentinel/paths.ts";
import { ownSkillLinks, readManifest } from "../skills.ts";
import { userHome } from "../env-path.ts";

const plainRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

/** A guest-driven turn's app-server: shell, unified exec and image reads (codex-cli 0.159.0
 * `features`) off, web search too. Security invariant: this computer's own hooks, notify command, memories and ChatGPT
 * apps (codex-cli 0.172.0 `features`) stay out of it too. */
export const GUEST_CONFINED_CODEX_ARGS = [
  "-c", "features.shell_tool=false", "-c", "features.unified_exec=false", "-c", "features.view_image=false", "-c", 'web_search="disabled"',
  "-c", "features.hooks=false", "-c", "features.memories=false", "-c", "features.apps=false", "-c", "notify=[]",
] as const;

/** Codex writes skills of its own to its home folder as it starts, after the paths of the others were read here. Off, it
 * neither writes nor loads them, and leaves the ones already there as they are (codex-cli 0.160.1, 0.180.0). */
const WITHOUT_CODEX_SKILLS_ARGS = ["-c", "skills.bundled.enabled=false"] as const;

export function codexShellDisabled(config: unknown): boolean {
  const features = plainRecord(plainRecord(config)?.features);
  return features?.shell_tool === false && features?.unified_exec === false && features?.view_image === false;
}

/** Security invariant: a guest's turn runs only when Codex took every closer and has no MCP server on but the ones this
 * turn mounted, so nothing from this computer's own Codex setup reaches the guest. */
export function codexGuestConfigClosed(config: unknown, mounted: ReadonlySet<string>): boolean {
  const record = plainRecord(config);
  const features = plainRecord(record?.features);
  if (!codexShellDisabled(config) || features?.hooks !== false || features?.memories !== false || features?.apps !== false) return false;
  const notify = record?.notify;
  if (notify !== undefined && !(Array.isArray(notify) && notify.length === 0)) return false;
  const servers = record?.mcp_servers;
  if (servers === undefined) return true;
  const catalog = plainRecord(servers);
  if (!catalog) return false;
  return Object.entries(catalog).every(([name, entry]) => mounted.has(name) || plainRecord(entry)?.enabled === false);
}

const homeOf = (env: Record<string, string | undefined>) => env.CODEX_HOME || join(userHome(env), ".codex");

/** Security invariant: Codex reads its home folder's AGENTS.md into every turn and has no switch to leave it out, so a
 * guest's turn never runs on a Codex home that has one. */
export function codexHomeHasInstructions(env: Record<string, string | undefined>): boolean {
  return ["AGENTS.override.md", "AGENTS.md"].some((name) => {
    try {
      return readFileSync(join(homeOf(env), name), "utf8").trim().length > 0;
    } catch {
      return false;
    }
  });
}

type SkillTurn = Pick<SendTurnInput, "botId" | "cwd" | "guestConfined" | "asksForEveryTool" | "skillsConfined" | "confinedWhy">;

/** How far codex-cli (0.160.1, 0.180.0) reads below a skills folder. */
const SKILL_FOLDERS_DEEP = 6, SKILL_FOLDERS_MAX = 2_000;

/** The SKILL.md files Codex finds below `root`, read as it reads them: level by level and by name, so that both stop at the
 * same folders, links followed, hidden folders and those it may not open left out. A skill's own subfolders count too,
 * its npm packages among them. */
function skillFilesUnder(root: string): string[] {
  const files: string[] = [], seen = new Set<string>();
  for (let depth = 0, level = [root]; depth <= SKILL_FOLDERS_DEEP && level.length; depth++) {
    const below: string[] = [];
    for (const folder of level) {
      const real = resolveThroughLinks(folder);
      if (seen.has(real)) continue;
      if (seen.size === SKILL_FOLDERS_MAX) return files;
      seen.add(real);
      let entries;
      try { entries = readdirSync(folder, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : 1)) {
        const path = join(folder, entry.name);
        if (entry.name === "SKILL.md") files.push(path);
        else if (!entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink() && isDirectory(path))) below.push(path);
      }
    }
    level = below;
  }
  return files;
}

/** This computer's own skills; for a turn that reads no skill also those of its folder, where the bot's are linked, and of
 * the project around it (`.agents/skills`, and the `.codex/skills` of its Codex settings). */
function confinedSkillFiles(turn: SkillTurn, env: Record<string, string | undefined>): string[] {
  const home = userHome(env), own = codexSkillRoots(home, env.CODEX_HOME);
  const project = turn.skillsConfined ? nativeProjectSkillFolders("codex", turn.cwd ?? null, home) : [];
  return [...own, join(own[0]!, ".system"), ...project, ...project.map((folder) => join(folder, "..", "..", ".codex", "skills"))].flatMap(skillFilesUnder);
}

/** Security invariant: a turn that reads no skill starts only once Codex itself says that every skill it found is off. The
 * paths on its command line are no proof: another version may look in other folders. `list` answers its `skills/list`. */
export async function assertCodexSkillsOff(turn: SkillTurn, list: () => Promise<unknown>): Promise<void> {
  if (!turn.skillsConfined) return;
  const folders = await list().then((answer) => plainRecord(answer)?.data, () => undefined);
  const off = Array.isArray(folders) && folders.every((folder) => {
    const skills = plainRecord(folder)?.skills;
    return Array.isArray(skills) && skills.every((skill) => plainRecord(skill)?.enabled === false);
  });
  if (!off) throw new Error(`This Codex could not switch this computer's skills off, so it can't run this turn. Update Codex, or switch this bot to Claude.${turn.confinedWhy ? ` ${turn.confinedWhy}` : ""}`);
}

const statOf = (path: string) => { try { return statSync(path); } catch { return undefined; } };
const isFile = (path: string) => statOf(path)?.isFile() === true;
const isDirectory = (path: string) => statOf(path)?.isDirectory() === true;

/** `-c skills.config=[…]` selecting each SKILL.md this bot switched off by absolute path: a `name` selector would also
 * match the same-named skills linked into the turn's `.agents/skills`. codex-cli (0.163.0–0.167.0) keeps
 * `[[skills.config]]` from config.toml in effect alongside it and reads the list once per turn. */
export function codexDisabledNativeSkillArgs(botId: string | undefined, env: Record<string, string | undefined>, alsoOff: readonly string[] = [], cwd?: string): string[] {
  const denied: { names: string[]; origins: string[] } = botId ? deniedNativeSkills(botId) : { names: [], origins: [] };
  const own = botId ? readManifest(botId) : {};
  const names = new Set([...denied.names, ...Object.keys(own)]);
  const files = new Set<string>();
  function deny(path: string) {
    if (!isFile(path)) return;
    files.add(path);
    files.add(resolveThroughLinks(path));
  }
  if (names.size) {
    const home = userHome(env);
    const ownLinks = botId ? ownSkillLinks(botId) : undefined;
    for (const root of [...codexSkillRoots(home, env.CODEX_HOME), ...nativeProjectSkillFolders("codex", cwd ?? null, home)]) {
      for (const name of names) {
        const folder = join(root, name);
        const granted = ownLinks?.get(name);
        if (!granted || resolveThroughLinks(folder) !== resolveThroughLinks(granted)) deny(join(folder, "SKILL.md"));
      }
    }
  }
  for (const path of denied.origins) deny(path);
  for (const path of alsoOff) deny(path);
  if (!files.size) return [];
  const tables = [...files].map((file) => `{path=${JSON.stringify(file)},enabled=false}`).join(",");
  return ["-c", `skills.config=[${tables}]`];
}

/** Guest confinement and per-bot native skill disables for one Codex turn. A turn that keeps this computer's own setup out
 * gets the guest closers and none of this computer's own skills. */
export function codexTurnConfigArgs(turn: SkillTurn, env: Record<string, string | undefined>): string[] {
  const withoutOwnSkills = turn.skillsConfined || keepsOwnSetupOut(turn);
  return [
    ...(keepsOwnSetupOut(turn) ? GUEST_CONFINED_CODEX_ARGS : []),
    ...(withoutOwnSkills ? WITHOUT_CODEX_SKILLS_ARGS : []),
    ...codexDisabledNativeSkillArgs(turn.botId, env, withoutOwnSkills ? confinedSkillFiles(turn, env) : [], turn.cwd),
  ];
}

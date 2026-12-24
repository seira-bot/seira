import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

import { userHome } from "../../env-path.ts";
import type { TurnFolders } from "../../folder-access.ts";
import { parseJsonc } from "./opencode-jsonc.ts";

type Env = Record<string, string | undefined>;
type Json = Record<string, unknown>;
interface Rule { action: string; resource: string; effect: string }

const AGENT_KEYS = ["mode", "agent", "agents"] as const;
const AGENT_FOLDERS = ["agent", "agents", "mode", "modes"];

const object = (value: unknown): Json | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
const text = (path: string): string => { try { return readFileSync(path, "utf8"); } catch { return ""; } };

export const limitsFolders = (folders: TurnFolders | undefined): boolean =>
  folders !== undefined && (folders.limited || folders.grants.some((grant) => !grant.write));

/** The three shapes in which OpenCode may name a file of a read-only folder: absolute, relative to the working folder,
 * and without the leading slash. */
export function readOnlyPatterns(folders: TurnFolders, cwd: string): string[] {
  return folders.grants.filter((grant) => !grant.write).flatMap(({ path }) =>
    [path, relative(resolve(cwd), path), path.replace(/^[\\/]+/u, "")].flatMap((base) => [join(base, "**"), base]));
}

/** OpenCode 2 reads the second name before the first. */
export function withoutProjectConfig(env: Env): void {
  env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
  env.OPENCODE_CONFIG_PROJECT_DISABLE = "1";
}

/** The instruction files that OpenCode reads for a project, up to the root of its repository. Without the project's
 * configuration it leaves them out, so they are named one by one. A link out of the project does not count. */
export function projectInstructions(cwd: string): string[] {
  const folders: string[] = [];
  for (let folder = resolve(cwd); ; folder = dirname(folder)) {
    folders.push(folder);
    if (existsSync(join(folder, ".git"))) break;
    if (dirname(folder) === folder) { folders.length = 1; break; }
  }
  const inside = (path: string): boolean => {
    try { return realpathSync(path).startsWith(realpathSync(folders.at(-1)!) + sep); } catch { return false; }
  };
  return folders.toReversed().flatMap((folder) => ["AGENTS.md", "CLAUDE.md"].map((name) => join(folder, name)).filter(inside).slice(0, 1));
}

/** The .md files under `folder`, through links too, as OpenCode finds them. */
function promptFiles(folder: string, prefix = "", depth = 0): string[] {
  let names: string[];
  try { names = readdirSync(folder); } catch { return []; }
  return names.flatMap((name) => {
    const path = join(folder, name);
    let directory = false;
    try { directory = statSync(path).isDirectory(); } catch { return []; }
    if (directory) return depth < 8 ? promptFiles(path, `${prefix}${name}/`, depth + 1) : [];
    return name.endsWith(".md") ? [prefix + name] : [];
  });
}

/** The agents that a configuration of the person's gives rules of their own, in the order OpenCode reads it. */
function agentsWithRules(env: Env, globalDir: string, content: Json): string[] {
  const names = new Set<string>();
  const note = (name: string, agent: Json | undefined) => {
    if (agent?.disabled === true || agent?.disable === true) names.delete(name);
    else if (agent && ["permission", "permissions", "tools"].some((key) => agent[key] !== undefined)) names.add(name);
  };
  const read = (config: unknown) => {
    for (const key of AGENT_KEYS) for (const [name, agent] of Object.entries(object(object(config)?.[key]) ?? {})) note(name, object(agent));
  };
  for (const folder of new Set([globalDir, join(userHome(env), ".opencode"), ...(env.OPENCODE_CONFIG_DIR ? [env.OPENCODE_CONFIG_DIR] : [])])) {
    for (const name of ["config.json", "opencode.json", "opencode.jsonc"]) read(parseJsonc(text(join(folder, name))));
    for (const top of AGENT_FOLDERS) {
      for (const file of promptFiles(join(folder, top))) {
        const head = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/u.exec(text(join(folder, top, file)))?.[1];
        if (head === undefined || !/^\s*["']?(?:permissions?|tools)["']?\s*:/mu.test(head)) continue;
        const named = /^["']?name["']?\s*:\s*(["']?)(.+?)\1\s*(?:\s#.*)?$/mu.exec(head)?.[2];
        names.add(named ?? file.slice(0, -".md".length));
      }
    }
  }
  if (env.OPENCODE_CONFIG) read(parseJsonc(text(env.OPENCODE_CONFIG)));
  read(content);
  return [...names];
}

/** OpenCode substitutes {env:…} and {file:…} in the text of its configuration, and home for a leading ~ or $HOME. */
const BRACE = "\uE000";
const literal = (resource: string): string => resource.replaceAll("{", BRACE);
const inFolder = (resource: string): string => literal(resource.replace(/^[~$]/u, "?"));

/** Gives OpenCode 2 the turn's folder rules. It takes rules from its configuration, where OPENCODE_CONFIG_CONTENT comes
 * last. An agent's own rules follow the general ones, so each agent that has some gets the turn's rules again. */
export function configureOpenCodeFolders(env: Env, turn: { folders?: TurnFolders; cwd: string; fullAuto: boolean; globalDir: string; ownFolder: boolean }): void {
  const limits = limitsFolders(turn.folders);
  if (turn.fullAuto && !limits) return;
  let policy: Json = {};
  try { policy = object(JSON.parse(env.OPENCODE_PERMISSION ?? "")) ?? {}; } catch { /* no rules */ }
  const rulesOf = (action: string): Rule[] => {
    const rule = policy[action];
    return Object.entries(typeof rule === "string" ? { "*": rule } : object(rule) ?? {}).flatMap(([resource, effect]) =>
      typeof effect === "string" ? [{ action, resource: literal(resource), effect }] : []);
  };
  const rules = [
    ...rulesOf("external_directory"),
    // Full access allows everything here; the person's own refusals stay.
    ...(turn.fullAuto ? [] : rulesOf("edit")),
    ...(turn.folders ? readOnlyPatterns(turn.folders, turn.cwd) : []).map((resource) => ({ action: "edit", resource: inFolder(resource), effect: "deny" })),
  ];
  if (!rules.length) return;
  const config = object(parseJsonc(env.OPENCODE_CONFIG_CONTENT ?? "")) ?? {};
  const after = (own: unknown) => [...(Array.isArray(own) ? own : []), ...rules];
  const next: Json = { ...config, permissions: after(config.permissions) };
  if (limits) {
    const agents: Json = { ...object(config.agents) };
    for (const name of agentsWithRules(env, turn.globalDir, config)) {
      const own = object(agents[name]);
      agents[name] = { ...own, permissions: after(own?.permissions) };
    }
    if (Object.keys(agents).length) next.agents = agents;
    const instructions = turn.ownFolder ? [] : projectInstructions(turn.cwd).map(literal);
    if (instructions.length) next.instructions = [...(Array.isArray(config.instructions) ? config.instructions : []), ...instructions];
  }
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(next).replaceAll(BRACE, "\\u007b");
}

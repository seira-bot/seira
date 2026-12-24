import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

import { parse as parseYaml } from "yaml";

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

/** The agent of an .md file, under each name that OpenCode may give it. A header that cannot be read counts as one with rules. */
function agentFile(text: string, fileName: string): { names: string[]; agent: Json } | undefined {
  if (!/^\uFEFF?---/u.test(text)) return undefined;
  const head = /^\uFEFF?---[^\n]*\n([\s\S]*?)\n---/u.exec(text)?.[1] ?? "";
  let agent: Json | undefined;
  try { agent = object(parseYaml(head, { logLevel: "error", uniqueKeys: false })); } catch { /* not YAML */ }
  if (!agent) return { names: [fileName, ...(/^["']?name["']?[^\S\n]*:[^\S\n]*(["']?)(\S.*?)\1\s*$/mu.exec(head)?.slice(2, 3) ?? [])], agent: { permission: {} } };
  const { name } = agent;
  if (name === undefined || name === null || name === "") return { names: [fileName], agent };
  return { names: typeof name === "string" && !/^\d/u.test(name) ? [name] : [fileName, String(name)], agent };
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
        const found = agentFile(text(join(folder, top, file)), file.slice(0, -".md".length));
        for (const name of found?.names ?? []) note(name, found?.agent);
      }
    }
  }
  if (env.OPENCODE_CONFIG) read(parseJsonc(text(env.OPENCODE_CONFIG)));
  read(content);
  return [...names];
}

const isRule = (value: unknown): boolean => {
  const rule = object(value);
  return typeof rule?.action === "string" && typeof rule.resource === "string" && ["allow", "ask", "deny"].includes(String(rule.effect));
};

const AGENT_FIELDS: Record<string, (value: unknown) => boolean> = {
  model: (value) => typeof value === "string" && /^[^/]+\/./u.test(value),
  request: (value) => Object.values(object(value) ?? { none: 0 }).every((part) => object(part) !== undefined),
  system: (value) => typeof value === "string",
  description: (value) => typeof value === "string",
  mode: (value) => ["subagent", "primary", "all"].includes(String(value)),
  hidden: (value) => typeof value === "boolean",
  steps: (value) => Number.isInteger(value) && Number(value) > 0,
  disabled: (value) => typeof value === "boolean",
};
/** OpenCode drops an agent's whole entry for one field that it cannot read, and the turn's rules with it. */
const readableFields = (agent: Json | undefined): Json => Object.fromEntries(Object.entries(agent ?? {}).filter(([key, value]) => AGENT_FIELDS[key]?.(value)));

/** OpenCode substitutes {env:…} and {file:…} in the text of its configuration, and home for a leading ~ or $HOME. */
const BRACE = randomUUID();
const literal = (resource: string): string => resource.replaceAll("{", BRACE);
const inFolder = (resource: string): string => literal(resource.replace(/^[~$]/u, "?"));

/** Gives OpenCode 2 the turn's folder rules. It takes rules from its configuration, where OPENCODE_CONFIG_CONTENT comes
 * after every file of the person's. An agent's own rules follow the general ones, so each agent that has some gets the turn's rules again. */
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
    // The rule for every folder is the turn's only when the turn limits them; the person's own refusals stay otherwise.
    ...rulesOf("external_directory").filter((rule) => turn.folders?.limited || rule.resource !== "*"),
    // Full access allows everything here; the person's own refusals stay.
    ...(turn.fullAuto ? [] : rulesOf("edit")),
    ...(turn.folders ? readOnlyPatterns(turn.folders, turn.cwd) : []).map((resource) => ({ action: "edit", resource: inFolder(resource), effect: "deny" })),
  ];
  if (!rules.length) return;
  const config = object(parseJsonc(env.OPENCODE_CONFIG_CONTENT ?? "")) ?? {};
  const after = (own: unknown) => [...(Array.isArray(own) ? own.filter(isRule) : []), ...rules];
  const next: Json = { ...config, permissions: after(config.permissions) };
  if (limits) {
    const agents: Json = { ...object(config.agents) };
    for (const name of agentsWithRules(env, turn.globalDir, config)) {
      const own = object(agents[name]);
      agents[name] = { ...readableFields(own), permissions: after(own?.permissions) };
    }
    if (Object.keys(agents).length) next.agents = agents;
    const instructions = turn.ownFolder ? [] : projectInstructions(turn.cwd).map(literal);
    if (instructions.length) next.instructions = [...(Array.isArray(config.instructions) ? config.instructions : []), ...instructions];
  }
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(next).replaceAll(BRACE, "\\u007b");
}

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
const BUILT_IN_AGENTS = ["build", "plan", "general", "explore"];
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
  const head = /^\uFEFF?---[^\n]*\n([\s\S]*?)\r?\n---/u.exec(text)?.[1] ?? "";
  let agent: Json | undefined;
  try { agent = object(parseYaml(head, { logLevel: "error", uniqueKeys: false, merge: true })); } catch { /* not YAML */ }
  if (!agent) return { names: [fileName, ...(/^["']?name["']?[^\S\n]*:[^\S\n]*(["']?)(\S.*?)\1\s*$/mu.exec(head)?.slice(2, 3) ?? [])], agent: { permission: "unreadable" } };
  const { name } = agent;
  if (!name || typeof name === "object") return { names: [fileName], agent };
  return { names: typeof name === "string" && !/^\d/u.test(name) ? [name] : [fileName, String(name)], agent };
}

/** Actions that neither open a folder nor change a file by themselves. */
const OTHER_ACTIONS = new Set([
  "read", "bash", "shell", "glob", "grep", "list", "task", "subagent", "skill", "question", "webfetch", "websearch", "codesearch", "lsp", "todoread", "todowrite",
]);

/** Whether an agent's own rules could allow what the turn's folder rules deny. What cannot be read counts as yes. */
function loosensFolders(agent: Json): boolean {
  const opens = (action: unknown, effect: unknown) => effect !== "deny" && effect !== false && !(typeof action === "string" && OTHER_ACTIONS.has(action));
  const { tools, permission, permissions } = agent;
  const entries = (value: unknown): boolean => value !== undefined && (object(value)
    ? Object.entries(object(value)!).some(([action, rule]) => object(rule) ? Object.values(object(rule)!).some((effect) => opens(action, effect)) : opens(action, rule))
    : value !== "deny");
  return entries(tools) || entries(permission)
    || (permissions !== undefined && (!Array.isArray(permissions) || permissions.some((rule) => opens(object(rule)?.action, object(rule)?.effect))));
}

/** The agents that a configuration of the person's lets do more than the turn, in the order OpenCode reads it. */
function looserAgents(env: Env, globalDir: string, content: Json): string[] {
  const names = new Set<string>();
  const note = (name: string, agent: Json | undefined, off: boolean) => {
    if (off) names.delete(name);
    else if (agent && loosensFolders(agent)) names.add(name);
  };
  // Each form has its own key for an agent that is off. OpenCode ignores the other one.
  const read = (config: unknown, mayTurnOff = true) => {
    for (const key of AGENT_KEYS) {
      for (const [name, value] of Object.entries(object(object(config)?.[key]) ?? {})) {
        const agent = object(value);
        note(name, agent, mayTurnOff && agent?.[key === "agents" ? "disabled" : "disable"] === true);
      }
    }
  };
  const readFile = (path: string, mayTurnOff = true) => {
    const found = text(path), config = parseJsonc(found);
    // OpenCode fills in variables before it reads the file, so it may read one that this driver cannot.
    if (config === undefined && found.trim()) for (const name of BUILT_IN_AGENTS) note(name, { permission: "unreadable" }, false);
    read(config, mayTurnOff);
  };
  const home = join(userHome(env), ".opencode");
  for (const folder of new Set([globalDir, home, ...(env.OPENCODE_CONFIG_DIR ? [env.OPENCODE_CONFIG_DIR] : [])])) {
    // OpenCode may leave the home folder out together with the project's, so nothing there turns an agent off.
    const mayTurnOff = folder !== home;
    for (const name of ["config.json", "opencode.json", "opencode.jsonc"]) readFile(join(folder, name), mayTurnOff);
    for (const top of AGENT_FOLDERS) {
      for (const file of promptFiles(join(folder, top))) {
        const found = agentFile(text(join(folder, top, file)), file.slice(0, -".md".length));
        if (!found) continue;
        const newForm = ["permissions", "request", "system", "disabled"].some((key) => key in found.agent);
        for (const name of found.names) note(name, found.agent, mayTurnOff && found.agent[newForm ? "disabled" : "disable"] === true);
      }
    }
  }
  if (env.OPENCODE_CONFIG) readFile(env.OPENCODE_CONFIG);
  read(content);
  return [...names];
}

const EFFECTS: unknown[] = ["allow", "ask", "deny"], MODES: unknown[] = ["subagent", "primary", "all"];
const isRule = (value: unknown): boolean => {
  const rule = object(value);
  return typeof rule?.action === "string" && typeof rule.resource === "string" && EFFECTS.includes(rule.effect);
};

const AGENT_FIELDS: Record<string, (value: unknown) => boolean> = {
  model: (value) => typeof value === "string" ? /^[^/#]+\/[^#]+(?:#[^#]+)?$/u.test(value)
    : Boolean(object(value)?.providerID && object(value)?.model) && Object.values(object(value)!).every((part) => typeof part === "string"),
  request: (value) => Object.values(object(value) ?? { none: 0 }).every((part) => object(part) !== undefined)
    && Object.values(object(object(value)?.headers) ?? {}).every((header) => typeof header === "string"),
  system: (value) => typeof value === "string",
  description: (value) => typeof value === "string",
  mode: (value) => MODES.includes(value),
  color: (value) => typeof value === "string" && /^#[0-9a-f]{6}$/iu.test(value),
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

/** Names the instruction files of a project whose own configuration is off; false when there are none. */
function addProjectInstructions(config: Json, turn: { cwd: string; ownFolder: boolean }): boolean {
  const files = turn.ownFolder ? [] : projectInstructions(turn.cwd).map(literal);
  if (files.length) config.instructions = [...(Array.isArray(config.instructions) ? config.instructions : []), ...files];
  return files.length > 0;
}

function setConfigContent(env: Env, config: Json): void {
  const content = JSON.stringify(config).replaceAll(BRACE, "\\u007b");
  // One variable holds at most 128 KB on Linux and 32,767 characters on Windows. The engine cannot start above that.
  if (Buffer.byteLength(content) > (process.platform === "win32" ? 32_000 : 128_000)) {
    throw new Error("OpenCode cannot take this many folder rules at once. Give this bot fewer read-only folders, or remove permission settings from some of your OpenCode agents.");
  }
  env.OPENCODE_CONFIG_CONTENT = content;
}

/** OpenCode 1 takes the turn's rules from OPENCODE_PERMISSION, and does not start when its configuration has the
 * `permissions` of OpenCode 2 (1.18.35, 1.19.6). Only a turn without the project's configuration needs an entry here. */
export function configureOpenCode1(env: Env, turn: { folders?: TurnFolders; cwd: string; ownFolder: boolean }): void {
  if (!limitsFolders(turn.folders)) return;
  const own = env.OPENCODE_CONFIG_CONTENT?.trim() ? object(parseJsonc(env.OPENCODE_CONFIG_CONTENT)) : {};
  // OpenCode fills in variables before it reads the content, so it may read one that this driver cannot.
  if (own && addProjectInstructions(own, turn)) setConfigContent(env, own);
}

/** Gives OpenCode 2 the turn's folder rules. It takes rules from its configuration, where OPENCODE_CONFIG_CONTENT comes
 * after every file of the person's. An agent's own rules follow the general ones, so each agent that allows more gets the turn's rules again. */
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
    for (const name of looserAgents(env, turn.globalDir, config)) {
      const own = object(agents[name]);
      agents[name] = { ...readableFields(own), permissions: after(own?.permissions) };
    }
    if (Object.keys(agents).length) next.agents = agents;
    addProjectInstructions(next, turn);
  }
  setConfigContent(env, next);
}

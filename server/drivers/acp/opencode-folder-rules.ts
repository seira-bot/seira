// The permission rules that a turn gives to OpenCode: its folders, and at the Ask levels a question before each folder outside
// the project, each file change and each command.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { userHome } from "../../env-path.ts";
import { insideFolder, type TurnFolders } from "../../folder-access.ts";
import { parseJsonc } from "./opencode-jsonc.ts";
import { isRule, overlap, rulesFor, strictest, type Rule, type Work } from "./opencode-patterns.ts";
import { OWN_TOOLS, RESOURCE_TOOLS, SESSION_PLUGINS_OFF } from "./opencode-sessions.ts";
import { BUILT_IN_AGENTS, downTo, object, oldAgent, readSettings, realFolder, repositoryRoot, said, settingsIn, type Env, type Json, type Place, type Said, type Source } from "./opencode-settings.ts";

export interface Turn extends Place {
  folders?: TurnFolders;
  fullAuto: boolean;
  /** The working folder is one of Seira's own, so a file in it is never a project's setting or instruction. */
  ownFolder: boolean;
  /** Seira's own folders outside the working folder that the turn may use. */
  owned: string[];
}

export const limitsFolders = (folders: TurnFolders | undefined): boolean =>
  folders !== undefined && (folders.limited || folders.grants.some((grant) => !grant.write));

/** OpenCode takes a leading ~ or $HOME of a pattern for the home folder. */
const notHome = (pattern: string): string => pattern.replace(/^[~$]/u, "?");

/** The shapes in which OpenCode may name a file of a read-only folder: absolute, relative to the working folder, and
 * without the leading slash. OpenCode 1 names it by its path from the root of the working folder's repository (1.19.6). */
export function readOnlyPatterns(folders: TurnFolders, cwd: string, openCode1 = false): string[] {
  const here = resolve(cwd), real = realFolder(cwd), root = openCode1 ? repositoryRoot(real, true) : undefined;
  return folders.grants.filter((grant) => !grant.write).flatMap(({ path }) => [
    path, relative(here, path), path.replace(/^[\\/]+/u, ""), ...(path !== here && insideFolder(here, path) ? [".."] : []),
    ...(root ? [root !== real && insideFolder(root, path) ? "" : relative(root, path)] : []),
  ].flatMap((base) => [join(base, "**"), ...(base ? [base] : [])])).map(notHome);
}

/** OpenCode 2 reads the second name before the first. */
export function withoutProjectConfig(env: Env): void {
  env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
  env.OPENCODE_CONFIG_PROJECT_DISABLE = "1";
}

/** The instruction files that OpenCode reads for a project, up to the root of its repository. Without the project's
 * configuration it leaves them out, so they are named one by one. A link out of the project does not count. */
export function projectInstructions(cwd: string, openCode1 = false): string[] {
  const here = resolve(cwd), root = repositoryRoot(here, openCode1) ?? here;
  const inside = (path: string): boolean => { try { return realpathSync(path).startsWith(realpathSync(root) + sep); } catch { return false; } };
  return downTo(here, root).flatMap((folder) => ["AGENTS.md", "CLAUDE.md"].map((name) => join(folder, name)).filter(inside).slice(0, 1));
}

const own = (from: unknown, name: string): unknown => object(from) && Object.hasOwn(object(from)!, name) ? object(from)![name] : undefined;
const rule = (action: string, resource: string, effect: string): Rule => ({ action, resource, effect });
const inside = (folder: string): string[] => [folder, join(folder, "*")];
/** A project's settings are the work of others, so the time that they take has an end. */
const MOST_WORK = 1_000_000;
/** One variable holds at most 128 KB on Linux and 32,767 characters on Windows. The engine cannot start above that. */
const MOST_IN_VARIABLE = process.platform === "win32" ? 32_000 : 128_000;
/** No rule takes fewer characters than `"":"ask",`. */
const SHORTEST_RULE = 9;

/** What OpenCode 2 allows an agent before any settings, and what the built-in agents that change no file refuse themselves:
 * all but their own plans, which are a file change like any other here (2.2.5 to 2.6.7; 1.18.35, 1.19.6). */
const DEFAULTS: Rule[] = [rule("*", "*", "allow"), rule("read", "*.env", "ask"), rule("read", "*.env.*", "ask"), rule("read", "*.env.example", "allow")];
const READERS = ["plan", "explore"];
function refusedBy(name: string, { cwd, openCode1, fullAuto }: Turn, home: string, data: string): Rule[] {
  if (!READERS.includes(name)) return [];
  const root = repositoryRoot(realFolder(cwd), openCode1) ?? sep;
  const plans = openCode1 ? [".opencode/plans/*.md", relative(root, join(data, "plans", "*.md"))] : [join(home, ".opencode", "plan", "*")];
  return [rule("edit", "*", "deny"), ...(name === "plan" ? plans.map((resource) => rule("edit", resource, fullAuto ? "allow" : "ask")) : [])];
}

/** Which files of the working folder's repository a limited turn may not name, and which folders it may. OpenCode counts the
 * whole repository as the project, so `external_directory` does not hold there. OpenCode 2 names a file by its path from the
 * working folder and OpenCode 1 from the root of the repository (2.6.7, 1.19.6). These rules are for the tools that name a
 * file, which grep and glob do not. */
function repositoryLimits({ cwd, openCode1 }: Turn, allowed: string[], data: string): { closed: string[]; open: string[] } {
  const real = realFolder(cwd), root = repositoryRoot(real, openCode1);
  if (root && allowed.some((folder) => insideFolder(root, folder))) return { closed: [], open: [] };
  if (openCode1) return !root || root === real ? { closed: [], open: [] } : { closed: ["*"], open: [real, ...allowed, join(data, "tool-output")].map((folder) => pathFrom(root, folder)) };
  const near = root ? allowed.filter((folder) => insideFolder(folder, root) && !insideFolder(folder, real)) : [];
  return { closed: ["..", "../*"], open: [...new Set([resolve(cwd), real].flatMap((start) => near.map((folder) => pathFrom(start, folder))))] };
}
const pathFrom = (folder: string, path: string): string => notHome(relative(folder, path).replaceAll(sep, "/")).replaceAll("*", "?");

/** The rules of all settings from the first one on that is not the person's. Undefined when a rule of the person's is not
 * among them: in OpenCode 1 a project's word takes the place of a list, and its list that of a word. */
function sinceProject(all: Rule[], mine: Rule[]): Rule[] | undefined {
  const first = all.findIndex((each, index) => !isDeepStrictEqual(each, mine[index])), start = first < 0 ? all.length : first;
  let at = start;
  for (const each of mine.slice(start)) {
    while (at < all.length && !isDeepStrictEqual(all[at], each)) at += 1;
    if (at++ >= all.length) return undefined;
  }
  return all.slice(start);
}

/** OpenCode 1 joins the turn's rules to the settings, and a name that is already there keeps its place (1.18.35, 1.19.6).
 * `key`: where OpenCode 1 reads an agent last. `managed`: the actions
 * that only an administrator names for an agent, whose settings it joins after the turn's. */
interface Joining { names: Names; key: (agent: string) => "mode" | "agent"; managed: (agent: string) => string[] }
/** Patterns for each action that no settings use, of which the first one always counts. */
type Names = Map<string, string[]>;
function joining(sources: Source[], variable: Json, actions: Iterable<string>): Joining | undefined {
  const modes = new Set(sources.flatMap((source) => Object.keys(object(source.config.mode) ?? {})));
  const key = (agent: string) => modes.has(agent) ? "mode" : "agent";
  const named = (agent: string, managed: boolean) => sources.filter((source) => (source.from === "managed") === managed)
    .flatMap((source) => Object.keys(oldAgent(own(source.config[key(agent)], agent))));
  const used = new Set([variable, ...sources.flatMap(({ config }) => [config, ...[config.agent, config.mode].flatMap((agents) => Object.values(object(agents) ?? {}))].map(oldAgent))].flatMap(Object.keys));
  const names: Names = new Map();
  for (const action of actions) {
    const patterns = Array.from(action, (letter, at) => letter === "*" ? [] : [`${action.slice(0, at)}?${action.slice(at + 1)}`]).flat(), free = patterns.filter((pattern) => !used.has(pattern)).reverse();
    if (!free.length && sources.some((source) => source.from === "project")) return undefined;
    names.set(action, free.length ? free : patterns.slice(-1));
  }
  return { names, key, managed: (agent) => named(agent, true).filter((action) => !named(agent, false).includes(action)) };
}

interface TurnRules { general: Rule[]; agents: Map<string, Rule[]>; joining: Joining }

/** The turn's rules for every agent and for some agents by name. Both follow what the settings say, and the last rule that
 * matches wins. Undefined when the project's settings cannot be read for certain or would take too many rules.
 * Security: the person's own rules and an administrator's answer first, and a project's settings may only make an answer
 * stricter, because a repository must not decide what the person is asked. */
function turnRules(env: Env, turn: Turn, variable: Json): TurnRules | undefined {
  const sources = readSettings(env, turn);
  if (!sources) return undefined;
  const { openCode1, folders, fullAuto, cwd } = turn, home = userHome(env), form = { home, openCode1 };
  const data = join(env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode");
  const limits = limitsFolders(folders), limited = folders?.limited === true;
  const allowed = [...(limited || !fullAuto ? turn.owned : []), ...(folders?.grants ?? []).map((grant) => grant.path)];
  const shell = openCode1 ? "bash" : "shell";
  const asked = fullAuto ? [] : [...(limited ? [] : ["external_directory"]), "edit", shell];
  // The ACP mode of OpenCode 1 passes on no question of a helper agent, which would then wait for ever.
  const never = openCode1 && !fullAuto ? ["task"] : [];

  // OpenCode 1 joins an administrator's settings to the others. OpenCode 2 reads their rules after the turn's.
  const from = (...whose: Array<Source["from"]>) => said(sources.filter((source) => whose.includes(source.from)), form, openCode1 ? variable : {});
  const mine = openCode1 ? from("own", "managed") : from("own"), all = openCode1 ? from("own", "managed", "project") : from("own", "project");
  const managed = openCode1 ? [] : from("managed").general, off = from("own", "managed", "project").off;
  const told = openCode1 || fullAuto ? [] : said([], form, variable).general;

  const chosen = allowed.flatMap(inside).map((resource) => rule("external_directory", resource, "allow"));
  const work: Work = { left: sources.some((source) => source.from === "project") ? MOST_WORK : Infinity };
  const known = new Map<Rule[], Map<string, Rule[]>>();
  /** The rules of a list about an action. A list that counts for every agent is searched once. */
  const about = (rules: Rule[], action: string): Rule[] => {
    const before = known.get(rules) ?? new Map<string, Rule[]>(), found = before.get(action) ?? rulesFor(rules, action);
    if ((work.left -= 1 + (before.has(action) ? found.length : rules.length)) < 0) throw new RangeError("too much work");
    known.set(rules, before.set(action, found));
    return found;
  };
  /** What the person and an administrator answer, and for an agent also what Seira opens for every agent. */
  const answers = (action: string, name?: string): Rule[] => {
    if (never.includes(action)) return [rule(action, "*", "deny")];
    // OpenCode tells the model to read the rest of a long output there. OpenCode 1 opens such a folder by itself.
    const outputs = openCode1 ? [] : ["tool-output", "shell"].map((folder) => rule("external_directory", join(data, folder, "*"), "allow"));
    const first = asked.includes(action) ? [rule(action, "*", "ask"), ...outputs] : DEFAULTS;
    return [
      ...rulesFor([...first, ...(name === undefined ? [] : refusedBy(name, turn, home, data))], action), ...about(mine.general, action),
      ...(asked.includes(action) ? about(told, action) : []), ...(name === undefined ? [] : [chosen, managed, mine.agents.get(name) ?? []].flatMap((rules) => about(rules, action))),
    ];
  };
  const anyCase = (action: string) => process.platform === "win32" || (process.platform === "darwin" && !openCode1 && action !== shell);
  const narrowed = (action: string, name: string | undefined, theirs: Rule[], standing: "mine" | "theirs"): Rule[] => {
    const rules = strictest(answers(action, name), theirs, standing, anyCase(action), work);
    if (!rules) throw new RangeError("too many rules");
    return rules;
  };
  /** The answers to every name, for a place after the settings, with a project's stricter ones. */
  const restated = (action: string, name?: string): Rule[] => {
    const asks = openCode1 && action === "external_directory" ? [rule(action, "*", "ask")] : [];
    const first = [...asks, ...(name === undefined ? [] : rulesFor(refusedBy(name, turn, home, data), action))];
    const rules = (says: Said) => [...first, ...(name === undefined ? [says.general] : [says.general, chosen, managed, says.agents.get(name) ?? []]).flatMap((list) => about(list, action))];
    return [...answers(action, name), ...narrowed(action, name, sinceProject(rules(all), rules(mine)) ?? rules(all), "mine")];
  };
  /** The rules that hold a project to the person's answers where the settings stay as they are. */
  const held = (action: string, name?: string): Rule[] => {
    const rules = (says: Said) => about(name === undefined ? says.general : says.agents.get(name) ?? [], action);
    if (never.includes(action)) return rules(all).length ? answers(action) : [];
    const theirs = sinceProject(rules(all), rules(mine));
    return theirs ? narrowed(action, name, theirs, "theirs") : restated(action, name);
  };

  const repository = limited ? repositoryLimits(turn, allowed, data) : { closed: [], open: [] };
  const inFolder = (folder: string, rules: Rule[]): Rule[] => rules.flatMap((each) => [folder, `${folder}/*`].flatMap((part) =>
    overlap(each.resource, part, anyCase(each.action)) ?? (each.effect === "allow" ? [] : [part])).map((resource) => ({ ...each, resource })));
  /** The answers for one folder, which follow a rule that closes more than that. */
  const opened = (folder: string, action: string, name?: string): Rule[] => inFolder(folder, answers(action, name));
  /** A chosen folder needs no question, also where an agent of the person's asks for other folders. An administrator may ask. */
  const chosenFor = (name: string): Rule[] => {
    const [theirs, agent] = [managed, mine.agents.get(name) ?? []].map((rules) => about(rules, "external_directory")) as [Rule[], Rule[]];
    const rules = [...chosen, ...theirs, ...agent.map((each) => each.effect === "ask" && !theirs.length ? { ...each, effect: "allow" } : each)];
    return allowed.flatMap((folder) => inFolder(folder, rules));
  };
  const real = realFolder(cwd), root = openCode1 ? repositoryRoot(real, true) : undefined;
  const readOnly = (folders?.grants ?? []).filter((grant) => !grant.write), around = readOnly.filter(({ path }) => path !== real && insideFolder(real, path));
  const [closedAround, closed] = [around, readOnly.filter((grant) => !around.includes(grant))].map((grants) =>
    readOnlyPatterns({ limited, grants }, cwd, openCode1).map((resource) => rule("edit", resource, "deny")));
  const folderRules = (name?: string): Rule[] => [
    ...(limited ? [rule("external_directory", "*", "deny")] : []),
    ...(name === undefined ? chosen : chosenFor(name)),
    ...["read", "edit"].flatMap((action) => [
      ...repository.closed.map((resource) => rule(action, resource, "deny")),
      ...repository.open.flatMap((folder) => opened(folder, action, name)),
      ...(action === "read" && openCode1 && repository.closed.length ? [rule(action, "mcp:*", "allow")] : []),
    ]),
    ...closedAround!,
    // The names of OpenCode 1 for a read-only folder around the working folder also cover the working folder.
    ...(root && root !== real && around.length ? opened(pathFrom(root, real), "edit", name) : []),
    ...closed!,
  ];

  const ownTools = (name?: string): Rule[] => openCode1 ? [] : [OWN_TOOLS, ...RESOURCE_TOOLS.flatMap((tool) => restated(tool, name))];

  const general = [
    // OpenCode 1 asks before another folder by itself, and opens the folders of the person's skills.
    ...asked.flatMap((action) => openCode1 && action === "external_directory" ? held(action) : restated(action)),
    ...never.flatMap((action) => answers(action)),
    ...folderRules(),
    ...ownTools(),
  ];

  const agents = new Map<string, Rule[]>();
  let room = MOST_IN_VARIABLE / SHORTEST_RULE;
  const give = (name: string, rules: Rule[]) => {
    if (!rules.length || off.has(name)) return;
    if ((room -= rules.length) < 0) throw new RangeError("too many rules");
    agents.set(name, [...agents.get(name) ?? [], ...rules]);
  };
  // A general rule that lets an agent change a file follows what these agents refuse by themselves.
  const readers = asked.length || repository.open.length ? READERS : [];
  for (const name of readers) give(name, restated("edit", name));
  for (const name of all.agents.keys()) {
    for (const action of [...asked, ...never]) {
      if (action !== "edit" || !readers.includes(name)) give(name, held(action, name));
    }
  }
  // An agent's own rules follow the general ones, so each agent that allows more than the turn's folders gets them again.
  // An administrator's rules for one agent come last in OpenCode 2.
  const unread = sources.filter((source) => source.from !== "managed").flatMap((source) => source.unread), loose = new Set(limits ? unread : []);
  const opens = (rules: Rule[]) => ["external_directory", "edit", "read"].some((action) => rulesFor(rules, action).some((each) => each.effect !== "deny"));
  if (limits) for (const [name, rules] of [...mine.agents, ...from("maybe").agents]) if (opens(rules)) loose.add(name);
  if (limits && opens(managed)) for (const name of [...BUILT_IN_AGENTS, ...from("own", "maybe", "managed").agents.keys()]) loose.add(name);
  for (const name of new Set([...loose, ...(limits ? readers : [])])) give(name, folderRules(name).filter((each) => loose.has(name) || each.action === "edit"));
  const opensTools = (rules: Rule[]) => rules.some((each) => each.effect !== "deny" && overlap(each.action, OWN_TOOLS.action, false, work)?.length !== 0);
  const users = [...all.agents, ...from("maybe").agents].flatMap(([name, rules]) => opensTools(rules) ? [name] : []);
  for (const name of new Set([...unread, ...users])) give(name, ownTools(name));
  const joined = joining(sources, variable, new Set([...general, ...[...agents.values()].flat()].map((each) => each.action)));
  return joined && { general, agents, joining: joined };
}

const MODES: unknown[] = ["subagent", "primary", "all"], EFFECTS: unknown[] = ["allow", "ask", "deny"];
const isText = (value: unknown): boolean => typeof value === "string", isSwitch = (value: unknown): boolean => typeof value === "boolean";
const isCount = (value: unknown): boolean => Number.isInteger(value) && Number(value) > 0;
const isColour = (value: unknown): boolean => typeof value === "string" && /^#[0-9a-f]{6}$/iu.test(value);
const isWord = (value: unknown): boolean => EFFECTS.includes(value) || (object(value) !== undefined && Object.values(object(value)!).every((effect) => EFFECTS.includes(effect)));
type Fields = Record<string, (value: unknown) => boolean>;

const AGENT_FIELDS: Fields = {
  model: (value) => typeof value === "string" ? /^[^/#]+\/[^#]+(?:#[^#]+)?$/u.test(value)
    : Boolean(object(value)?.providerID && object(value)?.model) && Object.values(object(value)!).every((part) => typeof part === "string"),
  request: (value) => Object.values(object(value) ?? { none: 0 }).every((part) => object(part) !== undefined)
    && Object.values(object(object(value)?.headers) ?? {}).every((header) => typeof header === "string"),
  system: isText, description: isText, mode: (value) => MODES.includes(value), color: isColour, hidden: isSwitch, steps: isCount, disabled: isSwitch,
};
/** OpenCode 2 drops an agent's whole entry for one field that it cannot read, and the turn's rules with it. */
const readableFields = (agent: Json | undefined): Json => Object.fromEntries(Object.entries(agent ?? {}).filter(([key, value]) => AGENT_FIELDS[key]?.(value)));

/** The fields of an agent in the form of OpenCode 1, which OpenCode 2 reads too. It keeps any other field. */
const OLD_AGENT_FIELDS: Fields = {
  model: isText, variant: isText, prompt: isText, description: isText, disable: isSwitch, hidden: isSwitch, steps: isCount, maxSteps: isCount,
  temperature: Number.isFinite, top_p: Number.isFinite, options: (value) => object(value) !== undefined, mode: (value) => MODES.includes(value),
  tools: (value) => object(value) !== undefined && Object.values(object(value)!).every(isSwitch),
  color: (value) => isColour(value) || ["primary", "secondary", "accent", "success", "warning", "error", "info"].includes(value as string),
  permission: (value) => isWord(value) || (object(value) !== undefined && Object.values(object(value)!).every(isWord)),
};
const isOldAgent = (agent: unknown): agent is Json => object(agent) !== undefined && Object.entries(object(agent)!).every(([key, value]) => !Object.hasOwn(OLD_AGENT_FIELDS, key) || OLD_AGENT_FIELDS[key]!(value));

/** OpenCode substitutes {env:…} and {file:…} in the text of its configuration. */
const BRACE = randomUUID();
const literal = (value: string): string => value.replaceAll("{", BRACE);

/** Rules in the form of OpenCode 1, for the end of a `permission`. */
function asPermission(rules: Rule[], names: Names, spell = (resource: string) => resource): Json {
  const parts = new Map<string, Array<Map<string, string>>>();
  for (const { action, resource, effect } of rules) {
    const spelled = spell(resource), all = parts.get(action) ?? [new Map<string, string>()], last = all.at(-1)!;
    parts.set(action, all);
    // A number comes first among the names of an object, so the rules before it go into an object of their own.
    if (/^(?:0|[1-9]\d*)$/u.test(spelled) && last.size && all.length < names.get(action)!.length) all.push(new Map([[spelled, effect]]));
    else { last.delete(spelled); last.set(spelled, effect); }
  }
  return Object.fromEntries([...parts].flatMap(([action, all]) => all.map((effects, at) => [names.get(action)![at], Object.fromEntries(effects)])));
}

/** Names the instruction files of a project whose own configuration is off; false when there are none. */
function addProjectInstructions(config: Json, turn: Turn): boolean {
  const files = turn.ownFolder ? [] : projectInstructions(turn.cwd, turn.openCode1).map(literal);
  if (files.length) config.instructions = [...(Array.isArray(config.instructions) ? config.instructions : []), ...files];
  return files.length > 0;
}

/** Every permission by name: a wildcard alone leaves OpenCode's more specific folder and read rules in place. */
const ALL_1 = [
  "*", "external_directory", "read", "edit", "bash", "glob", "grep", "list", "task", "lsp", "skill", "webfetch", "websearch", "codesearch", "todoread", "todowrite", "doom_loop",
];

/** Gives OpenCode the turn's rules. OpenCode 2 takes them from its configuration, where OPENCODE_CONFIG_CONTENT comes after
 * every file of the person's and the project's. OpenCode 1 takes them from OPENCODE_PERMISSION, and does not start when its
 * configuration has the `permissions` of OpenCode 2, so there the rules of one agent have the older form. */
export function applyOpenCodeRules(env: Env, turn: Turn): void {
  const { openCode1, folders, fullAuto } = turn, limits = limitsFolders(folders);
  let variable: Json = {};
  try { variable = object(JSON.parse(env.OPENCODE_PERMISSION ?? "")) ?? {}; } catch { /* OpenCode leaves it out too */ }
  // Full access takes the place of the person's rules in this variable, which only OpenCode 1 reads.
  if (fullAuto) variable = Object.fromEntries(ALL_1.map((name) => [name, "allow"]));
  const opened = (folders?.grants ?? []).flatMap((grant) => inside(grant.path)).map((path) => [path, "allow"]);
  if (fullAuto && opened.length) variable.external_directory = { "*": "allow", ...Object.fromEntries(opened) };
  if (fullAuto) env.OPENCODE_PERMISSION = JSON.stringify(variable);
  if (turn.ownFolder || limits) withoutProjectConfig(env);
  if (fullAuto && !limits) return;
  const attempt = (withInstructions: boolean): Env | undefined => {
    // Settings of any depth are JSON, so what goes through them can run out of stack.
    try { return variablesWith(turnRules(env, turn, variable), env, turn, variable, withInstructions); } catch (error) {
      if (error instanceof RangeError) return undefined;
      throw error;
    }
  };
  let given = attempt(limits);
  if (!given) {
    withoutProjectConfig(env);
    given = attempt(true);
  }
  if (!given) throw new Error("OpenCode cannot take this many folder rules at once. Give this bot fewer read-only folders, or remove permission settings from some of your OpenCode agents.");
  Object.assign(env, given);
  if (openCode1) return;
  // OpenCode 2 loads its settings again as soon as one of their files changes. These rules are for the settings it starts with.
  if (!fullAuto) env.OPENCODE_FILEWATCHER_DISABLE = env.OPENCODE_DISABLE_FILEWATCHER = "1";
  // With this flag its tools name a file by its path from a folder that the bot chooses in the turn (2.5.1, 2.6.7).
  env.OPENCODE_FLAGS = [env.OPENCODE_FLAGS, "-machines"].filter(Boolean).join(",");
}

/** The variables that hold the turn's rules, or undefined when one cannot hold them. */
function variablesWith(rules: TurnRules | undefined, env: Env, turn: Turn, variable: Json, withInstructions: boolean): Env | undefined {
  if (!rules) return undefined;
  const { openCode1, cwd } = turn, { names, key: lastKey, managed } = rules.joining, variables: Env = {};
  const set = (name: string, config: Json): Env | undefined => {
    const content = JSON.stringify(config).replaceAll(BRACE, "\\u007b");
    if (Buffer.byteLength(content) > MOST_IN_VARIABLE) return undefined;
    variables[name] = content;
    return variables;
  };
  if (openCode1 && !set("OPENCODE_PERMISSION", { ...variable, ...asPermission(rules.general, names) })) return undefined;
  const content = env.OPENCODE_CONFIG_CONTENT ?? "", given = content.trim() ? object(parseJsonc(content)) ?? settingsIn(env, content, cwd) : {};
  // OpenCode 1 does not start with a configuration that is no JSON.
  if (openCode1 && !given) return variables;
  const next: Json = { ...given };
  // Of two rules with the same pattern the later one counts. A home folder that is still in a pattern came from a rule for
  // several actions, where OpenCode 2 reads no home folder.
  const literally = (list: Rule[]) => list.filter((each, index) => (each.action === "shell" || !/^(?:~|\$HOME)(?:[\\/]|$)/u.test(each.resource))
    && !list.some((later, at) => at > index && later.action === each.action && later.resource === each.resource))
    .map((each) => ({ ...each, resource: literal(each.resource) }));
  const kept = (list: unknown) => Array.isArray(list) ? list.filter(isRule) : [];
  if (!openCode1) {
    next.permissions = [...kept(next.permissions), ...literally(rules.general)];
    next.plugins = [...(Array.isArray(next.plugins) ? next.plugins : []), ...SESSION_PLUGINS_OFF];
  }
  const changed = new Map<string, Array<[name: string, agent: Json]>>();
  for (const [name, list] of rules.agents) {
    const entry = (key: string) => own(next[key], name);
    // OpenCode 2 reads one entry of an agent: `agents`, `mode`, or `agent`.
    const key = openCode1 ? lastKey(name) : (entry("agents") === undefined ? ["mode", "agent"].find((each) => isOldAgent(entry(each))) : undefined) ?? "agents";
    const agent = object(entry(key)), permission = typeof agent?.permission === "string" ? { "*": agent.permission } : object(agent?.permission);
    // An empty rule keeps the place of an administrator's before the turn's rules.
    const places = openCode1 ? Object.fromEntries(managed(name).map((action) => [action, {}])) : {};
    const agents = changed.get(key) ?? [];
    changed.set(key, agents);
    agents.push([name, key === "agents" ? { ...readableFields(agent), permissions: [...kept(agent?.permissions), ...literally(list)] }
      : { ...agent, permission: { ...permission, ...places, ...asPermission(list, names, literal) } }]);
  }
  for (const [key, agents] of changed) next[key] = { ...object(next[key]), ...Object.fromEntries(agents) };
  return (withInstructions && addProjectInstructions(next, turn)) || !openCode1 || rules.agents.size ? set("OPENCODE_CONFIG_CONTENT", next) : variables;
}

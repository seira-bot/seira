// What OpenCode's settings say about permissions, in the order in which OpenCode reads them (2.2.5 to 2.6.7; 1.18.35, 1.19.6).
// Known limit: rules that a company's server gives to OpenCode are not on this computer in a form to read, nor is a policy
// in the registry of Windows.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { parse as parseYaml } from "yaml";

import { userHome } from "../../env-path.ts";
import { parseJsonc } from "./opencode-jsonc.ts";
import { isRule, matcher, type Rule } from "./opencode-patterns.ts";

export type Env = Record<string, string | undefined>;
export type Json = Record<string, unknown>;
/** `managed`: the folder of an administrator's settings, when it is not the usual one. */
export interface Place { cwd: string; globalDir: string; openCode1: boolean; managed?: string }

export const object = (value: unknown): Json | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
const entriesOf = (value: unknown): Array<[string, unknown]> => Object.entries(object(value) ?? {});

export const realFolder = (path: string): string => { try { return realpathSync(path); } catch { return resolve(path); } };

/** Git goes on to the folder above a `.git` folder that holds no repository. */
function holdsRepository(folder: string): boolean {
  const git = join(folder, ".git");
  try {
    return !statSync(git).isDirectory() || (["objects", "refs"].every((name) => statSync(join(git, name)).isDirectory())
      && /^(?:ref:\s*refs\/|[\da-f]{40})/u.test(readFileSync(join(git, "HEAD"), "utf8")));
  } catch { return false; }
}

/** The root of the repository that holds a folder. OpenCode 1 knows git alone. */
export function repositoryRoot(folder: string, openCode1 = false): string | undefined {
  let root = folder;
  while (!holdsRepository(root) && (openCode1 || !existsSync(join(root, ".hg")))) {
    if (dirname(root) === root) return undefined;
    root = dirname(root);
  }
  return root;
}

/** A folder and the ones above it, from `top` or the root of the disk down. */
export function downTo(folder: string, top?: string): string[] {
  const folders = [folder];
  while (folders[0] !== top && dirname(folders[0]!) !== folders[0]) folders.unshift(dirname(folders[0]!));
  return folders;
}

const MOST_BYTES = 2_000_000, MOST_FILES = 2_000, MOST_FOLDERS = 8;
/** The time that the settings of a project may take, about half a microsecond each: for a character of JSON, an agent file,
 * and in the header of one a line that is read by itself and a sign. An alias there looks through all others. */
const MOST_OF_PROJECT = 2_000_000, CHARACTER = 2, AGENT_FILE = 1_000, LINE = 100, SIGN = 20;
const headerCost = (lines: string): number => lines.length + SIGN * (lines.match(/[^\w\s]|\n/gu)?.length ?? 0) + lines.split("*").length ** 2 / 25;

/** The text of a settings file: empty where there is none, undefined for a file that is too big or no plain file. */
function text(path: string): string | undefined {
  try {
    const file = statSync(path);
    return file.isDirectory() ? "" : file.isFile() && file.size <= MOST_BYTES ? readFileSync(path, "utf8") : undefined;
  } catch (error) {
    return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "") ? "" : undefined;
  }
}

/** A text with each {env:…} or {file:…} in it replaced; undefined when that makes it too long or one has no value. */
function replaced(source: string | undefined, kind: "env" | "file", value: (name: string, at: number) => string | undefined): string | undefined {
  if (source === undefined) return undefined;
  const open = `{${kind}:`, parts: string[] = [];
  let from = 0, size = 0;
  for (let at = source.indexOf(open); at >= 0;) {
    const name = at + open.length, end = source.indexOf("}", name);
    if (end < 0) break;
    if (end > name) {
      const text = value(source.slice(name, end), at);
      if (text === undefined || (size += text.length) > MOST_BYTES) return undefined;
      parts.push(source.slice(from, at), text);
      from = end + 1;
    }
    at = source.indexOf(open, Math.max(from, name));
  }
  return parts.join("") + source.slice(from);
}

/** Fills in {env:…} and {file:…}, which OpenCode does in the text before it reads it. */
function filled(env: Env, source: string, folder: string, escape: boolean): string | undefined {
  const values = replaced(source, "env", (name) => escape ? JSON.stringify(env[name] ?? "").slice(1, -1) : env[name] ?? "");
  let left = MOST_BYTES;
  return replaced(values, "file", (name, at) => {
    if (values!.slice(values!.lastIndexOf("\n", at) + 1, at).trimStart().startsWith("//")) return `{file:${name}}`;
    const found = text(resolve(folder, name.startsWith("~/") ? join(userHome(env), name.slice(2)) : name)) ?? "";
    return (left -= found.length) < 0 ? undefined : JSON.stringify(found.trim()).slice(1, -1);
  });
}

/** The settings in a text; undefined when it is no JSON. OpenCode escapes a variable only when its value breaks the text. */
export function settingsIn(env: Env, source: string, folder: string): Json | undefined {
  if (!source.trim()) return {};
  const read = (escape: boolean) => parseJsonc(filled(env, source, folder, escape) ?? "");
  const config = read(false) ?? read(true);
  return config === undefined ? undefined : object(config) ?? {};
}

/** More variables than this in one text of a project are not worth the time. */
const MOST_VARIABLES = 200;
const variablesIn = (source: string): number => source.split(/\{(?:env|file):/u, MOST_VARIABLES + 2).length - 1;

/** Whether a project's text says the same about permissions whatever a variable or another file holds. */
function isCertain(source: string, config: Json | undefined): config is Json {
  const permissions = (from: Json) => [from.tools, from.permission, from.permissions, ...["agent", "mode", "agents"].map((key) =>
    entriesOf(from[key]).map(([name, agent]) => [name, ...["tools", "permission", "permissions", "disable", "disabled"].map((part) => object(agent)?.[part])]))];
  const without = config && settingsIn({}, replaced(replaced(source, "env", () => ""), "file", () => "")!, "");
  // OpenCode takes this key for the object's prototype, so what is in it counts there.
  return without !== undefined && !JSON.stringify(config).includes('"__proto__":') && isDeepStrictEqual(permissions(config!), permissions(without));
}

const yaml = (lines: string): unknown => parseYaml(lines, { logLevel: "error", prettyErrors: false, uniqueKeys: false, merge: true });
/** What the header of an agent file says; null when it is no YAML. */
const header = (lines: string): Json | null => { try { return object(yaml(lines)) ?? {}; } catch { return null; } };

/** OpenCode takes a value that is no YAML for text, such as one with a colon. A list or an object may go on in the next line. */
const asText = (lines: string): string => lines.split("\n").map((line) => {
  const [, key, value] = /^([a-z_]\w*)\s*:\s*([^\s"'].*)$/iu.exec(line) ?? [];
  if (!key || !value || header(line) || (/^[[{]/u.test(value) && value.split(/[[{]/u).length > value.split(/[\]}]/u).length)) return line;
  return `${key}: ${JSON.stringify(value.trim())}`;
}).join("\n");

/** The text of the header of an agent file: undefined without one, null when it is of a kind that is not read here. */
function headerText(source: string): string | null | undefined {
  const body = /^\uFEFF?---(?!-)([\s\S]*)$/u.exec(source)?.[1];
  if (body === undefined) return undefined;
  const language = body.slice(0, Math.max(0, body.search(/\r?\n/u))), rest = language.trim() ? body.slice(language.length) : body;
  if (!["", "yaml", "yml", "json"].includes(language.trim())) return null;
  const end = rest.indexOf("\n---");
  return (end < 0 ? rest : rest.slice(0, end)).replace(/\r\n?/gu, "\n");
}

/** The .md files in `folder` and in the folders below it, through links too, while `most` has any left. `all` is false
 * when some of them were left out. */
function promptFiles(folder: string, deep: boolean, most: { left: number }): { files: string[]; all: boolean } {
  const found = { files: [] as string[], all: true };
  const look = (below: string, depth: number) => {
    let names: string[];
    try { names = readdirSync(join(folder, below)); } catch { return; }
    for (const name of names.sort()) {
      if (--most.left < 0) { found.all = false; return; }
      let isFolder = false;
      try { isFolder = statSync(join(folder, below, name)).isDirectory(); } catch { continue; }
      if (!isFolder) { if (/\.md$/iu.test(name)) found.files.push(below + name); }
      else if (deep && depth < MOST_FOLDERS) look(`${below}${name}/`, depth + 1);
      else if (deep) found.all = false;
    }
  };
  look("", 0);
  return found;
}

/** The person's own, an administrator's, or the project's. `maybe`: the person's, where not every OpenCode looks. */
type From = "own" | "managed" | "project" | "maybe";
/** `unread`: the agents that have settings which cannot be read here. */
export interface Source { from: From; config: Json; unread: string[] }

export const BUILT_IN_AGENTS = ["build", "plan", "general", "explore"];
const two = (folder: string): string[] => ["opencode.json", "opencode.jsonc"].map((name) => join(folder, name));
const isOn = (value: string | undefined): boolean => /^(?:1|true)$/iu.test(value ?? "");
const readsProject = (env: Env, openCode1: boolean): boolean =>
  !isOn(openCode1 ? env.OPENCODE_DISABLE_PROJECT_CONFIG : env.OPENCODE_CONFIG_PROJECT_DISABLE ?? env.OPENCODE_DISABLE_PROJECT_CONFIG);

/** The settings that a company's profile gives to a Mac. */
function profile(): string {
  if (process.platform !== "darwin") return "";
  try {
    const folder = "/Library/Managed Preferences", name = "ai.opencode.managed.plist";
    const file = [join(folder, userInfo().username, name), join(folder, name)].find((path) => existsSync(path));
    return file ? execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8", timeout: 5_000 }) : "";
  } catch { return ""; }
}

const MANAGED: Partial<Record<NodeJS.Platform, string>> = { darwin: "/Library/Application Support/opencode", win32: join(process.env.ProgramData || "C:\\ProgramData", "opencode") };

/** All settings that OpenCode reads for a turn, in its order.
 * Security: undefined when a part of the project's settings cannot be read here for certain, because it could then allow what nobody saw. */
export function readSettings(env: Env, { cwd, globalDir, openCode1, managed = MANAGED[process.platform] ?? "/etc/opencode" }: Place): Source[] | undefined {
  const homeFolder = join(userHome(env), ".opencode"), named = env.OPENCODE_CONFIG_DIR, content = env.OPENCODE_CONFIG_CONTENT;
  const project = readsProject(env, openCode1);
  const sources: Source[] = [];
  const names = { left: MOST_FILES };
  let certain = true, room = MOST_OF_PROJECT;
  /** Whether there is time for a text. A project whose settings are not certain needs none. */
  const fits = (from: From, size: number) => from !== "project" || (certain &&= (room -= size) >= 0);
  const add = (from: From, source: string | undefined, folder: string) => {
    if (!fits(from, source === undefined || variablesIn(source) <= MOST_VARIABLES ? CHARACTER * (source?.length ?? 0) : Infinity)) return;
    const config = source === undefined ? undefined : settingsIn(env, source, folder);
    if (from === "project" && !isCertain(source ?? "", config)) certain = false;
    sources.push({ from, config: config ?? {}, unread: config ? [] : BUILT_IN_AGENTS });
  };
  const file = (from: From, path: string) => { const found = text(path); if (found !== "") add(from, found, dirname(path)); };
  const agents = (from: From, folder: string) => {
    for (const top of ["agent", "agents", "mode", "modes"]) {
      const { files, all } = promptFiles(join(folder, top), top.startsWith("agent"), from === "project" ? names : { left: MOST_FILES });
      if (!all && from === "project") certain = false;
      for (const path of files) {
        const found = text(join(folder, top, path)), lines = found === undefined ? null : headerText(found);
        if (lines === undefined) continue;
        if (!fits(from, AGENT_FILE + (found?.length ?? 0) / 50 + headerCost(lines ?? ""))) return;
        let says = lines === null ? null : header(lines);
        if (lines && !says) {
          if (!fits(from, LINE * lines.split("\n").length + 2 * headerCost(lines))) return;
          says = header(asText(lines));
        }
        const name = says?.name;
        if (says === null && from === "project") certain = false;
        // Some versions name the agent after its file, the others as its header says.
        const isName = typeof name === "string" && name !== "" && !/^\d/u.test(name) && from !== "project";
        const names = isName ? [name] : [path.slice(0, -".md".length), ...(name && typeof name !== "object" ? [String(name)] : [])];
        const key = !openCode1 && ["permissions", "request", "system", "disabled"].some((part) => part in (says ?? {})) ? "agents" : "agent";
        sources.push({ from, config: { [key]: Object.fromEntries(names.map((each) => [each, says ?? {}])) }, unread: says ? [] : names });
      }
    }
  };
  const folder = (from: From, path: string) => { for (const each of two(path)) file(from, each); agents(from, path); };
  const whose = (path: string): From => path === homeFolder ? "own" : "project";
  const start = openCode1 ? realFolder(cwd) : resolve(cwd), folders = project ? downTo(start, openCode1 ? repositoryRoot(start, true) : undefined) : [];
  if (openCode1) {
    for (const path of [join(globalDir, "config.json"), ...two(globalDir)]) file("own", path);
    if (env.OPENCODE_CONFIG) file("own", resolve(cwd, env.OPENCODE_CONFIG));
    for (const path of folders.flatMap(two)) file("project", path);
    for (const path of new Set([globalDir, ...folders.toReversed().map((each) => join(each, ".opencode")), homeFolder, ...(named ? [named] : [])]))
      if (path === globalDir && path !== named) agents("own", path); else folder(path === named ? "own" : whose(path), path);
  } else {
    file("maybe", join(globalDir, "config.json"));
    folder("own", named || globalDir);
    if (named) folder("maybe", globalDir);
    if (env.OPENCODE_CONFIG) file("own", resolve(cwd, env.OPENCODE_CONFIG));
    for (const path of folders.flatMap(two)) file("project", path);
    for (const path of folders.map((each) => join(each, ".opencode"))) folder(whose(path), path);
    if (!folders.some((each) => join(each, ".opencode") === homeFolder)) folder("maybe", homeFolder);
  }
  if (content?.trim()) add("own", content, cwd);
  if (openCode1) for (const path of two(managed)) file("managed", path); else folder("managed", managed);
  const given = profile();
  if (given) add("managed", given, "/");
  return certain ? sources : undefined;
}

/** What settings say, put together as OpenCode does it: the rules for every agent, and those of the agents that are on. */
export interface Said { general: Rule[]; agents: Map<string, Rule[]>; off: Set<string> }

/** OpenCode 2's names for the tools and permissions of OpenCode 1. */
const RENAMED = new Map([["write", "edit"], ["patch", "edit"], ["apply_patch", "edit"], ["task", "subagent"], ["bash", "shell"]]);
const PATHS = new Set(["external_directory", "read", "edit"]);

const words = (permission: unknown): Json => typeof permission === "string" ? { "*": permission } : object(permission) ?? {};
const byTool = (tools: unknown): Json => Object.fromEntries(entriesOf(tools).filter(([, on]) => typeof on === "boolean")
  .map(([tool, on]) => [tool === "write" || tool === "patch" ? "edit" : tool, on ? "allow" : "deny"]));

/** The permissions of an agent in the form of OpenCode 1, where the older `tools` come first. */
export const oldAgent = (agent: unknown): Json => ({ ...byTool(object(agent)?.tools), ...words(object(agent)?.permission) });

/** OpenCode 1 joins an object to an object, and a key that is already there keeps its place. */
const joined = (...parts: Json[]): Json => {
  const all = new Map<string, unknown>();
  for (const part of parts) for (const [key, value] of Object.entries(part)) all.set(key, object(all.get(key)) && object(value) ? joined(object(all.get(key))!, object(value)!) : value);
  return Object.fromEntries(all);
};

/** The rules of an object that names actions, and of a list of rules. */
function rulesOf(from: unknown, { home, openCode1 }: { home: string; openCode1: boolean }): Rule[] {
  const rules = Array.isArray(from) ? from.filter(isRule) : entriesOf(from).flatMap(([action, rule]) =>
    Object.entries(words(rule)).map(([resource, effect]) => ({ action: openCode1 ? action : RENAMED.get(action) ?? action, resource, effect })).filter(isRule));
  return rules.map(({ action, resource, effect }) => ({ action, effect, resource: openCode1 ? resource.replace(/^(?:~(?=\/|$)|\$HOME)/u, () => home)
    : PATHS.has(action) ? resource.replace(/^(?:~(?=\/|$)|\$HOME(?=[\\/]|$))/u, () => home) : resource }));
}

/** `variable`: the person's OPENCODE_PERMISSION, which only OpenCode 1 reads. */
export function said(sources: Source[], form: { home: string; openCode1: boolean }, variable: Json = {}): Said {
  const all: Said = { general: [], agents: new Map(), off: new Set() };
  const note = (name: string, off: boolean, rules: Rule[]) => {
    if (off) { all.agents.delete(name); all.off.add(name); return; }
    all.off.delete(name);
    all.agents.set(name, [...all.agents.get(name) ?? [], ...rules]);
  };
  if (form.openCode1) {
    const parts = (agents: unknown): Json => Object.fromEntries(entriesOf(agents).map(([name, agent]) => {
      const off = object(agent)?.disable;
      return [name, { ...(typeof off === "boolean" ? { off } : {}), permission: oldAgent(agent) }];
    }));
    // It gives the general `tools` their permission names only after it has joined them.
    const together = (part: (config: Json) => Json): Json => joined(...sources.map(({ config }) => part(config)));
    all.general = rulesOf(joined(byTool(together(({ tools }) => object(tools) ?? {})), together(({ permission }) => words(permission)), variable), form);
    for (const [name, agent] of Object.entries(joined(together(({ agent }) => parts(agent)), together(({ mode }) => parts(mode))))) note(name, object(agent)!.off === true, rulesOf(object(agent)!.permission, form));
    return all;
  }
  for (const { config } of sources) {
    all.general.push(...[byTool(config.tools), words(config.permission), config.permissions].flatMap((from) => rulesOf(from, form)));
    // In one file the later key takes the place of the earlier one.
    const agents = new Map<string, () => void>();
    for (const [name, agent] of [...entriesOf(config.agent), ...entriesOf(config.mode)]) agents.set(name, () => note(name, object(agent)?.disable === true, rulesOf(oldAgent(agent), form)));
    for (const [name, agent] of entriesOf(config.agents)) agents.set(name, () => note(name, object(agent)?.disabled === true, Array.isArray(object(agent)?.permissions) ? rulesOf(object(agent)!.permissions, form) : []));
    for (const read of agents.values()) read();
  }
  all.general.push(...rulesOf(variable, form));
  return all;
}

const LOADED = ["agent", "mode", "command", "skill", "plugin", "tool"].flatMap((name) => [name, `${name}s`]);

/** Where the files of a path or a pattern are: the folder above its first wildcard, how deep below it, and their name. */
function whereabouts(pattern: string): { folder: string; depth: number; name: string } {
  const parts = pattern.replaceAll("\\", "/").split("/"), first = parts.findIndex((part) => /[*?[\]{}()!]/u.test(part)), last = parts.at(-1)!;
  if (first < 0) return { folder: pattern, depth: 0, name: "*" };
  return { folder: parts.slice(0, first).join("/") || (first > 0 ? "/" : ""), depth: parts.includes("**") ? MOST_FOLDERS : parts.length - first, name: /[[\]{}()!]/u.test(last) ? "*" : last };
}

/** Tells changed settings from unchanged ones, with the commands, skills, plugins and instructions beside them, for a process
 * that does not look at them again. Folders without any get the same answer, so that their conversations can share a process. */
export function settingsStamp(env: Env, { cwd, globalDir }: Place): string {
  const hash = createHash("sha256"), home = userHome(env), above = readsProject(env, false) ? downTo(resolve(cwd)) : [], own = env.OPENCODE_CONFIG_DIR || globalDir;
  const beside = { left: MOST_FILES }, instructed = { left: MOST_FILES };
  /** Adds the files below a path that count by their name, while `most` has any left. */
  const look = (path: string, folders: number, most: { left: number }, counts: (name: string) => boolean = () => true) => {
    if (--most.left < 0) return;
    try {
      const file = statSync(path);
      if (!file.isDirectory()) { if (counts(basename(path))) hash.update(`${path}\0${file.size} ${file.mtimeMs}\0`); }
      else if (folders > 0) {
        const inside = readdirSync(path, { withFileTypes: true }).filter((each) => !["node_modules", ".git"].includes(each.name));
        most.left -= inside.length / 50;
        for (const each of inside) if (!each.isFile() || counts(each.name)) look(join(path, each.name), folders - 1, most, counts);
      }
    } catch { /* it is not there */ }
  };
  const fromHome = (path: string) => path.startsWith("~/") ? join(home, path.slice(2)) : path;
  const read = (path: string): string => {
    const found = text(path);
    if (found !== "") hash.update(`${path}\0${found ?? "?"}\0`);
    return found ?? "";
  };
  const upwards = above.length ? downTo(resolve(cwd), repositoryRoot(resolve(cwd))).toReversed() : [globalDir];
  let room = MOST_BYTES;
  /** What a configuration names: files in its text, instructions here or in a folder above, and folders of skills. */
  const named = (source: string, folder: string) => {
    if ((room -= source.length) < 0 || variablesIn(source) > MOST_VARIABLES) return;
    replaced(source, "file", (name) => { look(resolve(folder, fromHome(name)), 0, instructed); return ""; });
    const { instructions, skills } = settingsIn(env, source, folder) ?? {};
    const paths = (from: unknown) => (Array.isArray(from) ? from : []).filter((each): each is string => typeof each === "string" && !/^https?:/iu.test(each)).map(fromHome);
    for (const pattern of paths(instructions)) {
      const { folder: base, depth, name } = whereabouts(pattern), counts = matcher(name);
      for (const start of isAbsolute(base) ? ["/"] : upwards) look(resolve(start, base), depth, instructed, counts);
    }
    for (const path of paths(skills)) look(resolve(cwd, path), MOST_FOLDERS, instructed);
  };
  const settings = new Set([own, ...above.map((folder) => join(folder, ".opencode"))]);
  for (const path of [...above, ...settings].flatMap(two).concat(env.OPENCODE_CONFIG ? resolve(cwd, env.OPENCODE_CONFIG) : [])) named(read(path), dirname(path));
  named(env.OPENCODE_CONFIG_CONTENT ?? "", cwd);
  for (const path of [join(globalDir, "AGENTS.md"), join(home, ".claude", "CLAUDE.md"), ...above.flatMap((folder) => ["AGENTS.md", "CLAUDE.md"].map((name) => join(folder, name)))]) read(path);
  for (const folder of settings) for (const name of LOADED) look(join(folder, name), MOST_FOLDERS, beside);
  for (const folder of new Set([home, ...above])) for (const name of [".claude", ".agents"]) look(join(folder, name, "skills"), MOST_FOLDERS, beside);
  return hash.digest("hex").slice(0, 16);
}

/** Lets a tool call of an MCP server run as long as `ms` on OpenCode 1, which otherwise ends one after 60 seconds (1.19.6)
 * while the server is still at work. A server with a `timeout` of its own keeps it, and so does a time that the person gave
 * in this variable. OpenCode 2 waits 12 hours (2.6.7) and needs nothing. */
export function allowLongMcpCalls(env: Env, cwd: string, ms: number): void {
  const content = env.OPENCODE_CONFIG_CONTENT ?? "";
  const given = content.trim() ? object(parseJsonc(content)) ?? settingsIn(env, content, cwd) : {};
  // OpenCode 1 does not start with a configuration that is no JSON, and says so itself.
  if (!given || (given.experimental !== undefined && !object(given.experimental))) return;
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...given, experimental: { mcp_timeout: ms, ...object(given.experimental) } });
}

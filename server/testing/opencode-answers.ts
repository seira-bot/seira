/** What OpenCode does with permission rules, for tests of the rules that the driver sends. */
type Json = Record<string, unknown>;
interface Rule { action: string; resource: string; effect: string }

const object = (value: unknown): Json | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;

/** `*` is any text, `?` any one character, and a pattern that ends in " *" also matches without that end. */
const matches = (pattern: string, value: string): boolean => {
  const all = pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replaceAll("*", ".*").replaceAll("?", ".");
  return new RegExp(`^${all.endsWith(" .*") ? `${all.slice(0, -3)}( .*)?` : all}$`, "su").test(value);
};
const lastAnswer = (rules: Rule[], action: string, resource: string): string | undefined =>
  rules.findLast((rule) => matches(rule.action, action) && matches(rule.resource, resource))?.effect;

const joined = (one: Json, other: Json): Json => {
  const all: Json = { ...one };
  for (const [key, value] of Object.entries(other)) all[key] = object(all[key]) && object(value) ? joined(object(all[key])!, object(value)!) : value;
  return all;
};
const words = (permission: unknown): Json => typeof permission === "string" ? { "*": permission } : object(permission) ?? {};
const toolWords = (tools: unknown): Json => Object.fromEntries(Object.entries(object(tools) ?? {}).map(([tool, on]) =>
  [["write", "edit", "patch"].includes(tool) ? "edit" : tool, on ? "allow" : "deny"]));
const rulesOf = (permission: Json): Rule[] => Object.entries(permission).flatMap(([action, rule]) =>
  Object.entries(words(rule)).map(([resource, effect]) => ({ action, resource, effect: String(effect) })));

/** The answer of OpenCode 1 (1.18.35, 1.19.6) to an agent: `settings` in the order in which it reads them, OPENCODE_CONFIG_CONTENT
 * and an administrator's after them, then OPENCODE_PERMISSION. A key that is already there keeps its place. */
export function openCode1Answer(from: { settings?: unknown[]; content?: string; managed?: unknown; variable?: string; agent?: string }, action: string, resource: string): string | undefined {
  const agents = (value: unknown): Json => Object.fromEntries(Object.entries(object(value) ?? {}).map(([name, agent]) =>
    [name, { permission: { ...toolWords(object(agent)?.tools), ...words(object(agent)?.permission) } }]));
  const config = [...from.settings ?? [], JSON.parse(from.content ?? "{}"), from.managed ?? {}].map((settings) => object(settings) ?? {})
    .map((settings): Json => ({ tools: object(settings.tools) ?? {}, permission: words(settings.permission), agent: agents(settings.agent), mode: agents(settings.mode) })).reduce(joined, {});
  const agent = object(joined(object(config.agent) ?? {}, object(config.mode) ?? {})[from.agent ?? "build"]);
  const general = joined(toolWords(config.tools), joined(object(config.permission) ?? {}, JSON.parse(from.variable ?? "{}")));
  return lastAnswer([
    { action: "*", resource: "*", effect: "allow" }, { action: "external_directory", resource: "*", effect: "ask" },
    ...(["plan", "explore"].includes(from.agent ?? "") ? [{ action: "edit", resource: "*", effect: "deny" }] : []),
    ...rulesOf(general), ...rulesOf(object(agent?.permission) ?? {}),
  ], action, resource);
}

/** OpenCode 2's names for the tools and permissions of OpenCode 1. */
const renamed = (action: string): string => ({ write: "edit", patch: "edit", task: "subagent", bash: "shell" } as Record<string, string>)[action] ?? action;
const oldRules = (permission: Json): Rule[] => rulesOf(permission).map((rule) => ({ ...rule, action: renamed(rule.action) }));
const listed = (rules: unknown): Rule[] => Array.isArray(rules) ? rules as Rule[] : [];

/** The answer of OpenCode 2 (2.2.5 to 2.6.7) to an agent: `settings` in the order in which it reads them, OPENCODE_CONFIG_CONTENT
 * after them, then an administrator's. The rules of an agent follow all general ones. */
export function openCode2Answer(from: { settings?: unknown[]; content?: string; managed?: unknown; agent?: string }, action: string, resource: string): string | undefined {
  const name = from.agent ?? "build", files = [...from.settings ?? [], JSON.parse(from.content ?? "{}"), from.managed ?? {}].map((settings) => object(settings) ?? {});
  const allow = { action: "*", resource: "*", effect: "allow" };
  let own: Rule[] = [];
  for (const file of files) {
    // In one file `agents` takes the place of `mode`, and `mode` that of `agent`.
    const now = object(object(file.agents)?.[name]), old = object(object(file.mode)?.[name]) ?? object(object(file.agent)?.[name]);
    if (now?.disabled === true || (!now && old?.disable === true)) own = [];
    else own.push(...now ? listed(now.permissions) : oldRules({ ...toolWords(old?.tools), ...words(old?.permission) }));
  }
  return lastAnswer([
    allow, { action: "read", resource: "*.env", effect: "ask" },
    ...(["plan", "explore"].includes(name) ? [{ action: "edit", resource: "*", effect: "deny" }] : []),
    ...files.flatMap((file) => [...oldRules(toolWords(file.tools)), ...oldRules(words(file.permission)), ...listed(file.permissions)]), ...own,
  ], action, resource);
}

/** The built-in plugin of OpenCode 2 that brings each of its own tools (2.2.5, 2.5.1, 2.6.7). */
export const OPENCODE_2_TOOLS: Record<string, string> = Object.fromEntries(Object.entries({
  "opencode.tools": ["opencode_session_move", "opencode_session_rename", "opencode_worktree_create", "opencode_worktree_list", "opencode_worktree_remove"],
  "opencode.tool.cross-session": ["opencode_session_create", "opencode_session_prompt"],
  "opencode.tool.session-interrupt": ["opencode_session_interrupt"],
  "opencode.tool.session-search": ["opencode_session_search", "opencode_session_read"],
  "opencode.tool.automation": ["create", "update", "list", "pause", "resume", "delete"].map((name) => `automation_${name}`),
  "opencode.tool.schedule": ["create", "list", "pause", "resume", "delete"].map((name) => `opencode_schedule_${name}`),
  "opencode.tool.cd": ["cd"],
}).flatMap(([plugin, tools]) => tools.map((tool) => [tool, plugin])));

/** Whether OpenCode 2 offers a tool to an agent, or to the agent's scripts: its plugin is on, and no rule refuses it for everything. */
export function openCode2Offers(from: Parameters<typeof openCode2Answer>[0], tool: string): boolean {
  const plugin = OPENCODE_2_TOOLS[tool], files = [...from.settings ?? [], JSON.parse(from.content ?? "{}"), from.managed ?? {}];
  const entries = files.flatMap((file) => { const { plugins } = object(file) ?? {}; return Array.isArray(plugins) ? plugins : []; });
  const on = entries.reduce((now, entry) => entry === `-${plugin}` ? false : entry === plugin || now, true);
  return on && openCode2Answer(from, tool === "opencode_worktree_remove" ? "edit" : tool, "any") !== "deny";
}

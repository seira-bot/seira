import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { TurnFolders } from "../../folder-access.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { configureOpenCode1, configureOpenCodeFolders, limitsFolders, projectInstructions, readOnlyPatterns, withoutProjectConfig } from "./opencode-folder-rules.ts";
import { parseJsonc } from "./opencode-jsonc.ts";

let root: string, globalDir: string, cwd: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seira-opencode-rules-")));
  globalDir = join(root, "config", "opencode");
  cwd = join(root, "work");
  mkdirSync(cwd, { recursive: true });
});
afterEach(() => removeTempDir(root));

const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const OUTSIDE = { action: "external_directory", resource: "*", effect: "deny" };
const LIMITED: TurnFolders = { limited: true, grants: [] };

function configure(env: Record<string, string | undefined> = {}, turn: { folders?: TurnFolders; fullAuto?: boolean; ownFolder?: boolean } = {}) {
  const all: Record<string, string | undefined> = { HOME: root, USERPROFILE: root, OPENCODE_PERMISSION: '{"external_directory":{"*":"deny"}}', ...env };
  configureOpenCodeFolders(all, { folders: "folders" in turn ? turn.folders : LIMITED, cwd, fullAuto: turn.fullAuto ?? false, globalDir, ownFolder: turn.ownFolder ?? false });
  return { text: all.OPENCODE_CONFIG_CONTENT, config: all.OPENCODE_CONFIG_CONTENT ? JSON.parse(all.OPENCODE_CONFIG_CONTENT) : undefined };
}

describe("OpenCode 2's folder rules", () => {
  it.each([
    ["has other settings", '{"theme":"dark",}', { theme: "dark" }],
    ["cannot be read", "{not json", {}],
    ["is not an object", "[]", {}],
  ])("puts the turn's rules in a configuration that %s", (_name, content, kept) => {
    expect(configure({ OPENCODE_CONFIG_CONTENT: content }).config).toEqual({ ...kept, permissions: [OUTSIDE] });
  });

  it("puts the turn's rules after the person's own, in order", () => {
    const own = { action: "*", resource: "*", effect: "allow" };
    const { config } = configure({
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { edit: "allow" }, permissions: [own] }),
      OPENCODE_PERMISSION: JSON.stringify({ bash: "ask", external_directory: { "*": "deny", "/srv/a": "allow" }, edit: "ask" }),
    });
    expect(config).toEqual({ permission: { edit: "allow" }, permissions: [
      own, OUTSIDE, { action: "external_directory", resource: "/srv/a", effect: "allow" }, { action: "edit", resource: "*", effect: "ask" },
    ] });
  });

  it("refuses changes in a read-only folder, and allows nothing for every folder", () => {
    const folders: TurnFolders = { limited: false, grants: [{ path: join(cwd, "docs"), write: false }, { path: join(root, "rw"), write: true }] };
    const env = { OPENCODE_PERMISSION: '{"external_directory":"allow","edit":{"*":"allow"}}' };
    const denied = readOnlyPatterns(folders, cwd).map((resource) => ({ action: "edit", resource, effect: "deny" }));
    expect(denied.map((rule) => rule.resource)).toEqual(expect.arrayContaining([join(cwd, "docs"), join(cwd, "docs", "**"), "docs", join("docs", "**")]));
    expect(configure(env, { folders, fullAuto: true }).config.permissions).toEqual(denied);
    expect(configure(env, { folders }).config.permissions).toEqual([{ action: "edit", resource: "*", effect: "allow" }, ...denied]);
  });

  it.each([undefined, { limited: false, grants: [{ path: "/srv/rw", write: true }] }])("leaves Full access without limits to the person's own rules", (folders) => {
    expect(configure({}, { folders, fullAuto: true }).text).toBeUndefined();
  });

  it("leaves agents and instructions alone in a turn that limits no folder", () => {
    put(join(globalDir, "opencode.json"), JSON.stringify({ agent: { build: { permission: { external_directory: "deny" } } } }));
    put(join(cwd, "AGENTS.md"), "a");
    const { config } = configure({ OPENCODE_PERMISSION: '{"external_directory":{"*":"allow","/srv/rw":"allow"}}' }, { folders: { limited: false, grants: [{ path: "/srv/rw", write: true }] } });
    expect(config).toEqual({ permissions: [{ action: "external_directory", resource: "/srv/rw", effect: "allow" }] });
  });

  it.each([undefined, "", "nonsense", "[]"])("adds nothing for a turn without rules (%s)", (OPENCODE_PERMISSION) => {
    expect(configure({ OPENCODE_PERMISSION }, { folders: undefined }).text).toBeUndefined();
  });

  it("keeps a folder name that OpenCode would read as a variable or as home", () => {
    const folders: TurnFolders = { limited: true, grants: ["a{env:HOME}b", "~", "$HOME", "a,]b"].map((name) => ({ path: join(cwd, name), write: false })) };
    const { text, config } = configure({}, { folders });
    expect(text).not.toContain("{env:");
    const resources = config.permissions.map((rule: { resource: string }) => rule.resource);
    expect(resources).toEqual(expect.arrayContaining(["a{env:HOME}b", "?", "?HOME", "a,]b"]));
    expect(resources.filter((resource: string) => /^[~$]/u.test(resource))).toEqual([]);
  });

  it("keeps the other places that hold a folder name as they are", () => {
    const folder = join(cwd, "a{env:HOME}\uE000b");
    put(join(folder, ".git", "HEAD"), ""); put(join(folder, "AGENTS.md"), "a");
    const env: Record<string, string | undefined> = { HOME: root, USERPROFILE: root, OPENCODE_PERMISSION: JSON.stringify({ external_directory: { "*": "deny", [folder]: "allow" } }) };
    configureOpenCodeFolders(env, { folders: LIMITED, cwd: folder, fullAuto: false, globalDir, ownFolder: false });
    expect(env.OPENCODE_CONFIG_CONTENT).not.toContain("{env:");
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({ permissions: [OUTSIDE, { ...OUTSIDE, resource: folder, effect: "allow" }], instructions: [join(folder, "AGENTS.md")] });
  });

  it("leaves out what would make OpenCode drop an agent's entry or the general rules", () => {
    const own = { action: "edit", resource: "*", effect: "allow" };
    const { config } = configure({ OPENCODE_CONFIG_CONTENT: JSON.stringify({
      permissions: [{ action: 3 }, own],
      agents: { build: { steps: "x", model: "a/b", request: { body: { seed: 1 } }, mode: ["all"], color: "red", permissions: [own, { action: "zz" }] } },
    }) });
    expect(config).toEqual({ permissions: [own, OUTSIDE], agents: { build: { model: "a/b", request: { body: { seed: 1 } }, permissions: [own, OUTSIDE] } } });
  });

  it.each<[string, object, object]>([
    ["a model without a variant's name", { model: "a/b#" }, {}],
    ["a model by its parts", { model: { providerID: "a", model: "b" } }, { model: { providerID: "a", model: "b" } }],
    ["a header that is not text", { request: { headers: { a: 1 } } }, {}],
    ["a colour", { color: "#a0b1C2" }, { color: "#a0b1C2" }],
  ])("checks %s in an agent's entry", (_what, entry, kept) => {
    const own = { action: "edit", resource: "*", effect: "allow" };
    const { config } = configure({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ agents: { build: { ...entry, permissions: [own] } } }) });
    expect(config.agents.build).toEqual({ ...kept, permissions: [own, OUTSIDE] });
  });

  const open = { permission: { edit: "allow" } };
  const agentFile = "---\ndescription: x\npermission:\n  edit: allow\n---\nHi";
  it.each<[string, string, () => Record<string, string> | void]>([
    ["the global configuration", "build", () => put(join(globalDir, "opencode.json"), JSON.stringify({ agent: { build: open } }))],
    ["the plural key", "build", () => put(join(globalDir, "opencode.jsonc"), JSON.stringify({ agents: { build: { permissions: [{ action: "*", resource: "*", effect: "ask" }] } } }))],
    ["a mode", "plan", () => put(join(globalDir, "config.json"), JSON.stringify({ mode: { plan: { tools: { edit: true } } } }))],
    ["the home folder", "build", () => put(join(root, ".opencode", "opencode.json"), JSON.stringify({ agent: { build: open } }))],
    ["OPENCODE_CONFIG", "build", () => { put(join(root, "c.json"), JSON.stringify({ agent: { build: open } })); return { OPENCODE_CONFIG: join(root, "c.json") }; }],
    ["OPENCODE_CONFIG_DIR", "helper", () => { put(join(root, "dir", "agent", "helper.md"), agentFile); return { OPENCODE_CONFIG_DIR: join(root, "dir") }; }],
    ["OPENCODE_CONFIG_CONTENT", "build", () => ({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ agent: { build: open } }) })],
    ["an agent file", "team/helper", () => put(join(globalDir, "agents", "team", "helper.md"), agentFile)],
    ["an agent file with a name", "other", () => put(join(globalDir, "modes", "x.md"), agentFile.replace("description: x", 'name: "other" # note'))],
  ])("repeats the rules for an agent that has its own in %s", (_where, name, prepare) => {
    const { config } = configure(prepare() ?? {});
    expect(Object.keys(config.agents)).toEqual([name]);
    expect(config.agents[name].permissions).toEqual([OUTSIDE]);
  });

  const rules = "permission:\n  edit: allow";
  it.each<[string, string, string[]]>([
    ["an empty name", `---\nname:\n${rules}\n---\nHi`, ["x"]],
    ["a number as its name", `---\nname: 123\n${rules}\n---\nHi`, ["123", "x"]],
    ["its name on the next line", `---\nname: >-\n  build\n${rules}\n---\nHi`, ["build"]],
    ["braces", "---\n{permission: {edit: allow}}\n---\nHi", ["x"]],
    ["a JSON header", '---json\n{"permission":{"edit":"allow"}}\n---\nHi', ["x"]],
    ["Windows line endings", `\uFEFF---\r\nname: build\r\n${rules}\r\n---\r\nHi`, ["build"]],
    ["a header that is not YAML", `---\nname: build\ndescription: a: b: [\n${rules}\n---\nHi`, ["build", "x"]],
    ["rules, but is off", `---\ndisable: true\n${rules}\n---\nHi`, []],
    ["a list of settings as its name", `---\nname: {a: b}\n${rules}\n---\nHi`, ["x"]],
    ["Windows line endings and its name last", `---\r\n${rules}\r\nname: build\r\n---\r\nHi`, ["build"]],
    ["a YAML merge", "---\n<<: {permission: {edit: allow}}\n---\nHi", ["x"]],
    ["rules in the new form, and off in the old one", "---\ndisable: true\npermissions:\n  - {action: edit, resource: '*', effect: allow}\n---\nHi", ["x"]],
    ["no header", rules, []],
  ])("finds the agent of a file with %s", (_what, content, names) => {
    put(join(globalDir, "mode", "x.md"), content);
    expect(Object.keys(configure().config.agents ?? {}).sort()).toEqual(names);
  });

  it.each<[string, object, boolean]>([
    ["denies tools", { tools: { write: false, bash: false } }, false],
    ["denies actions", { permission: { edit: "deny", external_directory: { "*": "deny" } } }, false],
    ["denies everything", { permission: "deny" }, false],
    ["allows a shell and web pages", { permission: { bash: { "git *": "allow" }, webfetch: "allow" }, tools: { read: true } }, false],
    ["asks before a change", { permission: { edit: "ask" } }, true],
    ["allows one folder", { permission: { external_directory: { "*": "deny", "/srv/*": "allow" } } }, true],
    ["allows a tool that changes files", { tools: { patch: true } }, true],
    ["allows everything", { permission: "allow" }, true],
    ["allows by a pattern", { permission: { "e*": "allow" } }, true],
    ["has rules that are not a list", { permissions: "allow" }, true],
    ["is off under the key of the other form", { disabled: true, permission: "allow" }, true],
  ])("repeats the rules only for an agent that could allow more: one that %s", (_what, agent, repeated) => {
    put(join(globalDir, "opencode.json"), JSON.stringify({ agent: { build: agent } }));
    expect(Object.keys(configure().config.agents ?? {})).toEqual(repeated ? ["build"] : []);
  });

  it("does not let the home folder turn an agent off, which OpenCode may not read", () => {
    put(join(globalDir, "opencode.json"), JSON.stringify({ agent: { build: open } }));
    put(join(root, ".opencode", "opencode.json"), JSON.stringify({ agent: { build: { disable: true } } }));
    expect(Object.keys(configure().config.agents)).toEqual(["build"]);
  });

  it("reads a file with a byte-order mark, and counts one that it cannot read as rules for the built-in agents", () => {
    put(join(globalDir, "opencode.json"), `\uFEFF${JSON.stringify({ agent: { mine: open } })}`);
    expect(Object.keys(configure().config.agents)).toEqual(["mine"]);
    put(join(globalDir, "opencode.json"), '{"agent":{"build":{"steps":{env:NUM},"permission":"allow"}}}');
    expect(Object.keys(configure().config.agents)).toEqual(["build", "plan", "general", "explore"]);
    put(join(globalDir, "opencode.json"), "\n");
    expect(configure().config.agents).toBeUndefined();
  });

  it("measures the rules in bytes", () => {
    const folders: TurnFolders = { limited: true, grants: Array.from({ length: 20 }, (_, index) => ({ path: join(root, `${"\u65e5".repeat(400)}${index}`), write: false })) };
    expect(() => configure({}, { folders })).toThrow("fewer read-only folders");
  });

  it("says so when the rules do not fit in one variable", () => {
    put(join(globalDir, "opencode.json"), JSON.stringify({ agent: Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`helper-${index}`, open])) }));
    const folders: TurnFolders = { limited: true, grants: Array.from({ length: 20 }, (_, index) => ({ path: join(root, `customer-${index}`), write: false })) };
    expect(() => configure({}, { folders })).toThrow("fewer read-only folders");
  });

  it.skipIf(process.platform === "win32")("finds an agent file through a link", () => {
    put(join(root, "shared", "helper.md"), agentFile);
    mkdirSync(join(globalDir, "agents"), { recursive: true });
    symlinkSync(join(root, "shared"), join(globalDir, "agents", "shared"));
    expect(Object.keys(configure().config.agents)).toEqual(["shared/helper"]);
  });

  it("keeps an agent's settings and rules, and does not bring back one that is off", () => {
    put(join(globalDir, "opencode.json"), JSON.stringify({ agent: { off: { ...open, disable: true }, plain: { model: "a/b" } }, agents: { gone: { ...open, disabled: true } } }));
    put(join(globalDir, "agents", "plain.md"), "---\ndescription: x\n---\npermission: none");
    const own = { action: "edit", resource: "*", effect: "allow" };
    const { config } = configure({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ agents: { build: { model: "a/b", permissions: [own] } } }) });
    expect(config.agents).toEqual({ build: { model: "a/b", permissions: [own, OUTSIDE] } });
  });

  it("names the project's instruction files up to its repository, but not a link out of it", () => {
    put(join(root, "AGENTS.md"), "outside the repository");
    put(join(cwd, ".git", "HEAD"), "");
    put(join(cwd, "AGENTS.md"), "a"); put(join(cwd, "CLAUDE.md"), "b");
    const app = join(cwd, "app");
    put(join(app, "CLAUDE.md"), "c");
    expect(projectInstructions(app)).toEqual([join(cwd, "AGENTS.md"), join(app, "CLAUDE.md")]);
    const { config } = configure({ OPENCODE_CONFIG_CONTENT: '{"instructions":["mine.md"]}' });
    expect(config.instructions).toEqual(["mine.md", join(cwd, "AGENTS.md")]);
    expect(configure({}, { ownFolder: true }).config.instructions).toBeUndefined();
    if (process.platform === "win32") return;
    mkdirSync(join(app, "deep"));
    symlinkSync(join(root, "AGENTS.md"), join(app, "deep", "AGENTS.md"));
    expect(projectInstructions(join(app, "deep"))).toEqual([join(cwd, "AGENTS.md"), join(app, "CLAUDE.md")]);
  });

  it("looks for instruction files only in the working folder without a repository", () => {
    put(join(root, "AGENTS.md"), "above"); put(join(cwd, "AGENTS.md"), "here");
    expect(projectInstructions(cwd)).toEqual([join(cwd, "AGENTS.md")]);
  });

  it("knows which turns limit a folder, and turns the project's configuration off under both names", () => {
    expect([undefined, { limited: false, grants: [] }, { limited: false, grants: [{ path: "/a", write: true }] }, LIMITED, { limited: false, grants: [{ path: "/a", write: false }] }].map(limitsFolders))
      .toEqual([false, false, false, true, true]);
    const env = {};
    withoutProjectConfig(env);
    expect(env).toEqual({ OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_CONFIG_PROJECT_DISABLE: "1" });
  });

  it("reads JSON with comments and trailing commas without touching its strings", () => {
    expect(parseJsonc('{ "a": "x,]y", // note\n "b": [1, 2, /* c */ ], "c": "//,}", "d": "\\\\", "e": "\\",]", }')).toEqual({ a: "x,]y", b: [1, 2], c: "//,}", d: "\\", e: '",]' });
    expect(parseJsonc("{nope")).toBeUndefined();
  });
});

describe("OpenCode 1's configuration", () => {
  const READ_ONLY: TurnFolders = { limited: false, grants: [{ path: "/srv/a", write: false }] };
  const configure1 = (content?: string, turn: { folders?: TurnFolders; ownFolder?: boolean; cwd?: string } = {}) => {
    const env: Record<string, string | undefined> = { HOME: root, OPENCODE_PERMISSION: '{"external_directory":{"*":"deny"},"edit":"ask"}', ...(content === undefined ? {} : { OPENCODE_CONFIG_CONTENT: content }) };
    configureOpenCode1(env, { folders: "folders" in turn ? turn.folders : LIMITED, cwd: turn.cwd ?? cwd, ownFolder: turn.ownFolder ?? false });
    return env.OPENCODE_CONFIG_CONTENT;
  };

  it.each([["limited folders", LIMITED], ["a read-only folder", READ_ONLY]])("names the project's instruction files after the person's own, and nothing else, for %s", (_what, folders) => {
    put(join(cwd, ".git", "HEAD"), ""); put(join(cwd, "AGENTS.md"), "a"); put(join(cwd, "app", "CLAUDE.md"), "b");
    put(join(globalDir, "opencode.json"), JSON.stringify({ agent: { build: { permission: "allow" } } }));
    const own = { theme: "dark", agent: { build: { permission: { edit: "allow" } } } };
    const files = [join(cwd, "AGENTS.md"), join(cwd, "app", "CLAUDE.md")];
    const turn = { folders, cwd: join(cwd, "app") };
    expect(JSON.parse(configure1(JSON.stringify({ ...own, instructions: ["mine.md"] }), turn)!)).toEqual({ ...own, instructions: ["mine.md", ...files] });
    expect(JSON.parse(configure1(undefined, turn)!)).toEqual({ instructions: files });
  });

  it.each<[string, string | undefined, Parameters<typeof configure1>[1]]>([
    ["a turn without folders", '{"theme":"dark",}', { folders: undefined }],
    ["a turn that may change its one folder", undefined, { folders: { limited: false, grants: [{ path: "/srv/a", write: true }] } }],
    ["a folder of Seira's own", '{"theme":"dark"}', { ownFolder: true }],
    ["a configuration that only OpenCode can read", '{"agent":{"build":{"steps":{env:NUM},"permission":{"bash":"deny"}}}}', {}],
  ])("stays as it is for %s", (_what, content, turn) => {
    put(join(cwd, "AGENTS.md"), "a");
    expect(configure1(content, turn)).toBe(content);
  });

  it("stays as it is without an instruction file", () => {
    expect(configure1()).toBeUndefined();
    expect(configure1('{"theme":"dark",}')).toBe('{"theme":"dark",}');
  });

  it("keeps a folder name that OpenCode would read as a variable", () => {
    const folder = join(cwd, "a{env:HOME}b");
    put(join(folder, "AGENTS.md"), "a");
    const content = configure1(undefined, { cwd: folder })!;
    expect(content).not.toContain("{env:");
    expect(JSON.parse(content)).toEqual({ instructions: [join(folder, "AGENTS.md")] });
  });
});

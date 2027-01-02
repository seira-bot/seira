import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../../testing/cleanup.ts";
import { allowLongMcpCalls, readSettings, said, settingsStamp, type Env, type Source } from "./opencode-settings.ts";

let root: string, globalDir: string, cwd: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seira-opencode-settings-")));
  globalDir = join(root, "config", "opencode");
  cwd = join(root, "work");
  mkdirSync(cwd, { recursive: true });
});
afterEach(() => removeTempDir(root));

const put = (path: string, config: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof config === "string" ? config : JSON.stringify(config));
  return path;
};
const edit = (resource: string) => ({ permission: { edit: { [resource]: "deny" } } });
const read = (more: Env = {}, place: { openCode1?: boolean; cwd?: string } = {}) =>
  readSettings({ HOME: root, USERPROFILE: root, ...more }, { cwd, globalDir, openCode1: false, managed: join(root, "managed"), ...place });
const says = (sources: Source[] | undefined, openCode1 = false) => said(sources!, { home: root, openCode1 });
const order = (sources: Source[] | undefined) => sources!.map((source) => `${source.from} ${says([source]).general[0]?.resource ?? Object.keys(source.config)[0]}`);
const words = (rules: Array<{ action: string; resource: string; effect: string }>) => rules.map((rule) => `${rule.action} ${rule.resource} ${rule.effect}`);

describe("OpenCode's settings", () => {
  const everywhere = () => {
    put(join(globalDir, "config.json"), edit("oldest"));
    put(join(globalDir, "opencode.json"), edit("global"));
    put(join(globalDir, "opencode.jsonc"), `// note\r${JSON.stringify(edit("commented"))}`);
    put(join(globalDir, "agent", "a.md"), "---\npermission: ask\n---\nHi");
    put(join(root, ".opencode", "opencode.json"), edit("home"));
    put(join(root, "opencode.json"), edit("above"));
    put(join(cwd, "opencode.jsonc"), edit("project"));
    put(join(cwd, ".opencode", "opencode.json"), edit("project too"));
    put(join(cwd, ".opencode", "mode", "b.md"), "---\npermission: ask\n---\nHi");
    put(join(root, "managed", "opencode.json"), edit("company"));
    return { OPENCODE_CONFIG: put(join(root, "mine.json"), edit("named")), OPENCODE_CONFIG_CONTENT: JSON.stringify(edit("content")) };
  };

  it("come in the order OpenCode 2 reads them", () => {
    const named = everywhere();
    expect(order(read(named))).toEqual([
      "maybe oldest", "own global", "own commented", "own agent", "own named", "project above", "project project", "own home", "project project too", "project agent", "own content", "managed company",
    ]);
    put(join(root, "dir", "opencode.json"), edit("folder"));
    expect(order(read({ OPENCODE_CONFIG_DIR: join(root, "dir") }))?.slice(0, 5)).toEqual(["maybe oldest", "own folder", "maybe global", "maybe commented", "maybe agent"]);
  });

  it("come in the order OpenCode 1 reads them, up to the root of the repository", () => {
    const named = everywhere();
    expect(order(read(named, { openCode1: true }))).toEqual([
      "own oldest", "own global", "own commented", "own named", "project above", "project project", "own agent", "project project too", "project agent", "own home", "own content", "managed company",
    ]);
    put(join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n"); for (const name of ["objects", "refs"]) mkdirSync(join(cwd, ".git", name));
    expect(order(read({}, { openCode1: true }))).not.toContain("project above");
    expect(order(read())).toContain("project above");
  });

  it.each(["1", "true"])("leave out the project's where its configuration is off (%s), and with OpenCode 2 the home folder's", (off) => {
    everywhere();
    for (const openCode1 of [false, true]) {
      const sources = order(read({ OPENCODE_DISABLE_PROJECT_CONFIG: off }, { openCode1 }));
      expect(sources.filter((source) => source.startsWith("project"))).toEqual([]);
      expect(sources).toContain(openCode1 ? "own home" : "maybe home");
    }
    expect(order(read({ OPENCODE_CONFIG_PROJECT_DISABLE: "0", OPENCODE_DISABLE_PROJECT_CONFIG: "1" }))).toContain("project project");
  });

  it("are read in the old form and the new one, under the names of OpenCode 2", () => {
    put(join(globalDir, "opencode.json"), {
      permissions: [{ action: "shell", resource: "rm *", effect: "deny" }, { action: "edit" }, "x"],
      permission: { bash: { "*": "ask", "git *": "allow" }, task: "deny", edit: "{env:EDITS}", read: "maybe", constructor: "deny" },
      tools: { write: false, patch: true, webfetch: "no" },
    });
    expect(words(says(read({ EDITS: "ask" })).general)).toEqual([
      "edit * allow", "shell * ask", "shell git * allow", "subagent * deny", "edit * ask", "constructor * deny", "shell rm * deny",
    ]);
  });

  it("give a path from the home folder in full, and leave a command as it is", () => {
    put(join(globalDir, "opencode.json"), { permission: { edit: { "~/a/*": "ask", "$HOME": "deny", "~b": "ask" }, bash: { "~/run *": "allow" } } });
    expect(words(says(read()).general)).toEqual([`edit ${root}/a/* ask`, `edit ${root} deny`, "edit ~b ask", "shell ~/run * allow"]);
    expect(words(says(read({}, { openCode1: true }), true).general).at(-1)).toBe(`bash ${root}/run * allow`);
  });

  it("fill in a variable and a file as OpenCode does", () => {
    put(join(globalDir, "word.txt"), " deny\n");
    put(join(globalDir, "opencode.json"), '{\n // {file:./no.txt}\n "permission": { "bash": "{file:./word.txt}", "edit": {env:EDITS}, "{env:FOLDER}*": "ask" } }');
    expect(words(says(read({ EDITS: '"ask"', FOLDER: "x" })).general)).toEqual(["shell * deny", "edit * ask", "x* * ask"]);
    put(join(globalDir, "opencode.json"), '{"permission":{"edit":{"{env:FOLDER}":"deny"}}}');
    expect(words(says(read({ FOLDER: 'C:\\"x"' })).general)).toEqual(['edit C:\\"x" deny']);
    expect(words(says(read({ OPENCODE_CONFIG_CONTENT: '{"permission":{"bash":"{file:config/opencode/word.txt}"}}' }, { cwd: root })).general).at(-1)).toBe("shell * deny");
  });

  it.each([undefined, "", "nonsense", "[]", "null", '{"permission":3,"permissions":{},"tools":[]}'])("are none in %s", (OPENCODE_CONFIG_CONTENT) => {
    for (const openCode1 of [false, true]) expect(says(read({ OPENCODE_CONFIG_CONTENT }, { openCode1 }), openCode1).general).toEqual([]);
  });

  it("join as OpenCode 1 joins them", () => {
    put(join(globalDir, "config.json"), { permission: "ask" });
    put(join(globalDir, "opencode.jsonc"), '{ "permission": { "external_directory": "deny", /* no folders */ "bash": { "*": "ask" }, }, }');
    put(join(globalDir, "opencode.json"), { tools: { patch: false, webfetch: true }, agent: { build: { disable: true, permission: { edit: "ask", bash: "deny" } } } });
    const more = {
      OPENCODE_CONFIG: put(join(root, "mine.json"), { permission: { bash: { "git *": "allow" }, edit: { "*.md": "allow" } }, mode: { build: { permission: { edit: "deny", read: "ask" } } } }),
      OPENCODE_CONFIG_CONTENT: '{"permission":{"external_directory":{"/srv/*":"allow"}},"agent":{"build":{"disable":false,"tools":{"write":true}}}}',
    };
    const all = said(read(more, { openCode1: true })!, { home: root, openCode1: true }, { edit: "ask", list: "deny" });
    expect(words(all.general)).toEqual(["edit * ask", "webfetch * allow", "* * ask", "external_directory /srv/* allow", "bash * ask", "bash git * allow", "list * deny"]);
    expect(words(all.agents.get("build")!)).toEqual(["edit * deny", "bash * deny", "read * ask"]);
    expect(says(read({}, { openCode1: true }), true).off).toEqual(new Set(["build"]));
    // Both tools change files, and the later name counts, whatever file it came from.
    const tools = said([{ tools: { write: true } }, { tools: { edit: false } }, { tools: { write: true } }].map((config) => ({ from: "own", config, unread: [] })), { home: root, openCode1: true });
    expect(words(tools.general)).toEqual(["edit * deny"]);
  });

  describe("about agents", () => {
    const agents = (config: unknown, openCode1 = false) => {
      put(join(globalDir, "opencode.json"), config);
      const all = says(read({}, { openCode1 }), openCode1);
      return { ...Object.fromEntries([...all.agents].map(([name, rules]) => [name, words(rules)])), off: [...all.off] };
    };
    it("follow OpenCode 2's order: the later key of a file counts, and an agent that is off starts again", () => {
      const permission = { edit: "allow" };
      expect(agents({ agent: { a: { permission }, b: { permission, disable: true }, c: { tools: { bash: true }, permission: { "*": "deny", bash: "ask" } } }, mode: { a: { permission: "ask" } }, agents: { b: { permissions: [] }, d: { disabled: true } } }))
        .toEqual({ a: ["* * ask"], b: [], c: ["shell * ask", "* * deny"], off: ["d"] });
      put(join(root, "mine.json"), { agent: { a: { disable: true } } });
      expect(says(read({ OPENCODE_CONFIG: join(root, "mine.json"), OPENCODE_CONFIG_CONTENT: '{"agent":{"a":{"permission":{"bash":"ask"}}}}' })).agents.get("a")).toEqual([{ action: "shell", resource: "*", effect: "ask" }]);
    });

    const file = "---\ndescription: x\npermission:\n  edit: allow\n---\nHi";
    it.each<[string, string, string[] | null]>([
      ["a header", file, ["x"]],
      ["a name", file.replace("description: x", 'name: "other" # note'), ["other"]],
      ["an empty name", file.replace("description: x", "name:"), ["x"]],
      ["a number as its name", file.replace("description: x", "name: 123"), ["123", "x"]],
      ["its name on the next line", file.replace("description: x", "name: >-\n  build"), ["build"]],
      ["braces", "---\n{permission: {edit: allow}}\n---\nHi", ["x"]],
      ["a JSON header", '---json\n{"permission":{"edit":"allow"}}\n---\nHi', ["x"]],
      ["Windows line endings", `\uFEFF${file.replaceAll("\n", "\r\n")}`, ["x"]],
      ["bare carriage returns", file.replace("x\npermission:\n", "x\rpermission:\r"), ["x"]],
      ["a colon in its description", file.replace("x", "Use this when: always"), ["x"]],
      ["a tag before its description", file.replace("x", "[Tag] text"), ["x"]],
      ["a YAML merge", "---\n<<: {permission: {edit: allow}}\n---\nHi", ["x"]],
      ["no end of its header", file.slice(0, file.lastIndexOf("\n---")), ["x"]],
      ["rules in the new form, and off in the old one", "---\ndisable: true\npermissions:\n  - {action: edit, resource: '*', effect: allow}\n---\nHi", ["x"]],
      ["a header that cannot be read", file.replace("description: x", "description: 'x"), null],
      ["a script as its header", "---js\n{ permission: { edit: 'allow' } }\n---\nHi", null],
    ])("read a file with %s", (_what, content, names) => {
      put(join(globalDir, "agents", "x.md"), content);
      const sources = read()!;
      expect([...says(sources).agents].filter(([, rules]) => rules.length).map(([name]) => name).sort()).toEqual(names ?? []);
      expect(sources.flatMap((source) => source.unread)).toEqual(names ? [] : ["x"]);
    });

    it("find no agent in a file without a header, and one in a folder of its own", () => {
      put(join(globalDir, "agents", "x.md"), "permission:\n  edit: allow");
      put(join(globalDir, "agent", "team", "helper.md"), file);
      put(join(globalDir, "mode", "team", "not.md"), file);
      expect([...says(read()).agents.keys()]).toEqual(["team/helper"]);
    });

    it.skipIf(process.platform === "win32")("find a file through a link, and stop in a circle", () => {
      put(join(root, "shared", "helper.md"), file);
      mkdirSync(join(globalDir, "agents"), { recursive: true });
      symlinkSync(join(root, "shared"), join(globalDir, "agents", "shared"));
      symlinkSync(join(globalDir, "agents"), join(globalDir, "agents", "again"));
      expect([...says(read()).agents.keys()]).toContain("shared/helper");
    });
  });

  describe("of a project", () => {
    const file = (config: string) => { put(join(cwd, "opencode.json"), config); return read(); };
    it.each<[string, string]>([
      ["a value that needs no reading for permissions", '{"provider":{"x":{"apiKey":"{env:KEY}"}},"agent":{"a":{"prompt":"{file:./a.txt}","permission":"ask"}}}'],
      ["a comment and a trailing comma", '{ // a\n "permission": "ask", }'],
      ["nothing", " \n"],
    ])("count with %s", (_what, config) => {
      expect(file(config)?.some((source) => source.from === "project")).toBe(true);
    });

    it.each<[string, string]>([
      ["is no JSON", '{"agent":{"build":{"steps":{env:NUM},"permission":"allow"}}}'],
      ["has a permission from a variable", '{"agent":{"build":{"permission":"{env:HOME}"}}}'],
      ["has a permission from another file", '{"permission":{"bash":"{file:./word.txt}"}}'],
      ["hides an agent behind a variable with a value", '{"{env:HOME}agent":{"build":{"permission":"allow"}}}'],
      ["puts its settings on the prototype", '{"__proto__":{"agent":{"build":{"permission":"allow"}}}}'],
    ])("are not known when a file %s", (_what, config) => {
      put(join(cwd, "word.txt"), "deny");
      expect(file(config)).toBeUndefined();
    });

    it("show an agent that a variable without a value seems to hide", () => {
      expect([...says(file('{"{env:NOT_SET}agent":{"build":{"permission":"allow"}}}')).agents.keys()]).toEqual(["build"]);
    });

    it("are not known with an agent file that cannot be read, or too deep in its folder", () => {
      put(join(cwd, ".opencode", "agent", "x.md"), "---js\n{ permission: 'allow' }\n---\nHi");
      expect(read()).toBeUndefined();
      put(join(cwd, ".opencode", "agent", "x.md"), "---\nname: y\npermission: ask\n---\nHi");
      expect([...says(read()).agents.keys()]).toEqual(["x", "y"]);
      put(join(cwd, ".opencode", "agent", ..."abcdefghij".split(""), "z.md"), "---\npermission: ask\n---\nHi");
      expect(read()).toBeUndefined();
    });

    it.skipIf(process.platform === "win32")("are not known when a file is no plain file", () => {
      symlinkSync("/dev/zero", join(cwd, "opencode.json"));
      expect(read()).toBeUndefined();
    });
  });

  it.each<[string, () => void]>([
    ["with more variables than are worth the time", () => put(join(cwd, "opencode.json"), `{"theme":"${"{env:A}".repeat(201)}"}`)],
    ["with a large file of blanks in a variable again and again", () => { put(join(cwd, "a.txt"), " ".repeat(1_000_000)); put(join(cwd, "opencode.json"), `{"theme":"${"{file:a.txt}".repeat(3)}"}`); }],
    ["with a large file in a variable again and again", () => { put(join(cwd, "a.txt"), "x".repeat(1_000_000)); put(join(cwd, "opencode.json"), `{"theme":"${"{file:a.txt}".repeat(3)}"}`); }],
    ["that are too long together", () => { for (const name of ["opencode.json", "opencode.jsonc"]) put(join(cwd, name), `{"theme":"${"x".repeat(600_000)}"}`); }],
    ["with too many agent files", () => { for (let index = 0; index < 2_001; index += 1) put(join(cwd, ".opencode", "agent", `a${index}.md`), "---\nmode: all\n---\nHi"); }],
    ["with a header full of signs in an agent file", () => put(join(cwd, ".opencode", "agent", "a.md"), `---\na: [${"b,".repeat(100_000)}]\n---\nHi`)],
    ["with a header full of aliases in an agent file", () => put(join(cwd, ".opencode", "agent", "a.md"), `---\na: &a x\nb: [${"*a,".repeat(8_000)}]\n---\nHi`)],
    ["with a header that is read line by line in an agent file", () => put(join(cwd, ".opencode", "agent", "a.md"), `---\n${"a: b: c\n".repeat(20_000)}---\nHi`)],
  ])("of a project %s cannot be read for certain", (_what, prepare) => {
    prepare();
    expect(read()).toBeUndefined();
    expect(read({ OPENCODE_DISABLE_PROJECT_CONFIG: "1" })).toEqual([]);
  });

  it("of a project with many agents and long descriptions are read", () => {
    for (let index = 0; index < 150; index += 1) put(join(cwd, ".opencode", "agent", `a${index}.md`), `---\ndescription: ${"Use this agent for the work of others, not your own. ".repeat(40)}\npermission:\n  bash: ask\n---\nHi`);
    expect(says(read()).agents.size).toBe(150);
  });

  it("have a stamp that changes with a setting, an agent or a skill, and not with the time of an unchanged setting", () => {
    const stamp = (folder = cwd, more: Env = {}) => settingsStamp({ HOME: root, USERPROFILE: root, ...more }, { cwd: folder, globalDir, openCode1: false });
    const settings = put(join(globalDir, "opencode.json"), edit("a")), first = stamp();
    utimesSync(settings, 1, 1);
    put(join(cwd, "src", "a.ts"), "x");
    expect([stamp(), stamp(join(root, "other"))]).toEqual([first, first]);
    const seen = new Set([first]);
    for (const [path, content] of [[settings, "{}"], [join(cwd, "opencode.json"), "{}"], [join(cwd, ".opencode", "agent", "a.md"), "x"], [join(cwd, ".claude", "skills", "a", "SKILL.md"), "x"]] as const) {
      put(path, content);
      seen.add(stamp());
    }
    expect(seen.size).toBe(5);
    expect(stamp(cwd, { OPENCODE_DISABLE_PROJECT_CONFIG: "1" })).toBe(stamp(join(root, "other")));
  });

  it("have a stamp that changes with the instructions and the files that they name", () => {
    const stamp = (more: Env = {}) => settingsStamp({ HOME: root, USERPROFILE: root, ...more }, { cwd, globalDir, openCode1: false });
    put(join(globalDir, "opencode.json"), { instructions: ["~/notes/*.md", "https://a.example/x.md"], theme: "{file:theme.txt}" });
    put(join(cwd, "opencode.json"), { instructions: ["docs/**/guide*.md", "STYLE.md"], skills: ["more-skills"] });
    const seen = new Set([stamp()]);
    for (const path of [join(cwd, "AGENTS.md"), join(root, "AGENTS.md"), join(cwd, "CLAUDE.md"), join(globalDir, "AGENTS.md"), join(root, ".claude", "CLAUDE.md"), join(root, "notes", "a.md"), join(globalDir, "theme.txt"),
      join(cwd, "docs", "a", "b", "guide-1.md"), join(root, "docs", "guide.md"), join(root, "STYLE.md"), join(cwd, "more-skills", "x", "SKILL.md")]) {
      for (const content of ["one", "one more"]) { const { size } = seen; put(path, content); expect([path, seen.add(stamp()).size]).toEqual([path, size + 1]); }
    }
    const last = stamp();
    put(join(cwd, ".git", "docs", "guide.md"), "x");
    for (const path of [join(cwd, "src", "a.md"), join(cwd, "docs", "other.md"), join(root, "notes", "deep", "a.md"), join(cwd, "docs", "node_modules", "guide.md")]) put(path, "x");
    expect(stamp()).toBe(last);
    put(join(cwd, "RULES.md"), "x");
    const content = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: [join(cwd, "RULES.md")] }), OPENCODE_DISABLE_PROJECT_CONFIG: "1" }, given = stamp(content);
    put(join(cwd, "RULES.md"), "x and y");
    expect(stamp(content)).not.toBe(given);
  });

  it("have a stamp that counts agents and skills beside a pattern for more instructions than it looks at", () => {
    const stamp = () => settingsStamp({ HOME: root, USERPROFILE: root }, { cwd, globalDir, openCode1: false });
    put(join(cwd, "opencode.json"), { instructions: ["**/*.md", `**/${"*a".repeat(100_000)}`] });
    for (let index = 0; index < 2_100; index += 1) put(join(root, "notes", `${index}.md`), "x");
    const seen = new Set([stamp()]);
    for (const path of [join(cwd, "docs", "a.md"), join(cwd, ".opencode", "agent", "a.md"), join(cwd, ".claude", "skills", "a", "SKILL.md")]) { put(path, "x"); seen.add(stamp()); }
    expect(seen.size).toBe(4);
  });
});

describe("the time that OpenCode 1 gives an MCP tool call", () => {
  const given = (OPENCODE_CONFIG_CONTENT?: string, more: Record<string, string> = {}) => {
    const env = { OPENCODE_CONFIG_CONTENT, ...more };
    allowLongMcpCalls(env, tmpdir(), 960_000);
    return env.OPENCODE_CONFIG_CONTENT;
  };

  it("is added to what the variable holds", () => {
    for (const none of [undefined, "", " "]) expect(JSON.parse(given(none)!)).toEqual({ experimental: { mcp_timeout: 960_000 } });
    expect(JSON.parse(given('{"theme":"dark","experimental":{"batch_tool":true,},}')!)).toEqual({ theme: "dark", experimental: { mcp_timeout: 960_000, batch_tool: true } });
    expect(JSON.parse(given('{"model":{env:MODEL}}', { MODEL: '"a/b"' })!)).toEqual({ model: "a/b", experimental: { mcp_timeout: 960_000 } });
  });

  it("stays as the person gave it there", () => {
    expect(JSON.parse(given('{"experimental":{"mcp_timeout":5000}}')!)).toEqual({ experimental: { mcp_timeout: 5_000 } });
  });

  it.each(["{nope", '{"experimental":3}'])("leaves %s, which OpenCode refuses, for OpenCode to name", (content) => {
    expect(given(content)).toBe(content);
  });
});

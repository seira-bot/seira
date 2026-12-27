import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { TurnFolders } from "../../folder-access.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { openCode1Answer, openCode2Answer, openCode2Offers, OPENCODE_2_TOOLS } from "../../testing/opencode-answers.ts";
import { applyOpenCodeRules, limitsFolders, projectInstructions, readOnlyPatterns, withoutProjectConfig, type Turn } from "./opencode-folder-rules.ts";
import { parseJsonc } from "./opencode-jsonc.ts";
import type { Env } from "./opencode-settings.ts";

let root: string, globalDir: string, cwd: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seira-opencode-rules-")));
  globalDir = join(root, "config", "opencode");
  cwd = join(root, "work");
  mkdirSync(cwd, { recursive: true });
});
afterEach(() => removeTempDir(root));

const put = (path: string, content: unknown) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content)); };
const git = (folder: string) => { put(join(folder, ".git", "HEAD"), "ref: refs/heads/main\n"); for (const name of ["objects", "refs"]) mkdirSync(join(folder, ".git", name), { recursive: true }); };
const p = (permission: unknown) => ({ permission });
const LIMITED: TurnFolders = { limited: true, grants: [] };
const readOnly = (path: string): TurnFolders => ({ limited: false, grants: [{ path, write: false }] });

/** `text` is what the project's file says when that is not `project` as JSON. */
interface Files { own?: unknown; project?: unknown; text?: string; managed?: unknown }
type Options = Partial<Turn> & { env?: Env };
/** Starts a turn with these settings on the disk, and answers as the OpenCode that gets its environment. */
function start({ own, project, text, managed }: Files = {}, { env: more, ...options }: Options = {}) {
  const turn: Turn = { openCode1: false, cwd, globalDir, fullAuto: false, ownFolder: false, owned: [], managed: join(root, "managed"), ...options };
  if (own !== undefined) put(join(globalDir, "opencode.json"), own);
  if (project !== undefined) put(join(turn.cwd, "opencode.json"), text ?? project);
  if (managed !== undefined) put(join(turn.managed!, "opencode.json"), managed);
  const env: Env = { HOME: root, USERPROFILE: root, ...more };
  applyOpenCodeRules(env, turn);
  const from = { settings: [own, ...(env.OPENCODE_DISABLE_PROJECT_CONFIG === "1" ? [] : [project])], content: env.OPENCODE_CONFIG_CONTENT, managed, variable: env.OPENCODE_PERMISSION };
  const says = (action: string, resource: string, agent?: string) =>
    turn.openCode1 ? openCode1Answer({ ...from, agent }, action === "shell" ? "bash" : action, resource) : openCode2Answer({ ...from, agent }, action, resource);
  return { env, says, content: env.OPENCODE_CONFIG_CONTENT, config: env.OPENCODE_CONFIG_CONTENT === undefined ? undefined : JSON.parse(env.OPENCODE_CONFIG_CONTENT), variable: env.OPENCODE_PERMISSION === undefined ? undefined : JSON.parse(env.OPENCODE_PERMISSION) };
}

/** A configuration without what it says about OpenCode's own tools, which has tests of its own. */
function otherThanTools(whole: Record<string, any>): Record<string, any> {
  const config: Record<string, any> = { ...whole, permissions: whole.permissions.filter((rule: { action: string }) => !rule.action.startsWith("opencode_")) };
  delete config.plugins;
  return config;
}

const versions = [["OpenCode 1", true], ["OpenCode 2", false]] as const;
const X = "/srv/x/*", Y = "/srv/y/*";
type Answers = Array<[action: string, resource: string, effect: string]>;
const asWritten = ({ says }: { says: (action: string, resource: string, agent?: string) => string | undefined }, expected: Answers, agent?: string) =>
  expected.map(([action, resource]) => [action, resource, says(action, resource, agent)]);

describe.each(versions)("a turn at an Ask level with %s", (_version, openCode1) => {
  it.each<[string, object, Answers]>([
    ["nothing", {}, [["external_directory", X, "ask"], ["edit", "src/a.ts", "ask"], ["shell", "git status", "ask"], ["read", "src/a.ts", "allow"], ["webfetch", "https://a.example", "allow"]]],
    ["one answer that refuses", p({ external_directory: "deny", edit: "deny", bash: "deny" }), [["external_directory", X, "deny"], ["edit", "a", "deny"], ["shell", "ls", "deny"]]],
    ["one answer that allows", p({ external_directory: "allow", edit: "allow", bash: "allow" }), [["external_directory", X, "allow"], ["edit", "a", "allow"], ["shell", "ls", "allow"]]],
    ["a list", p({ external_directory: { [X]: "deny" }, edit: { "*.md": "allow", "a.md": "deny" }, bash: { "git status*": "allow" } }),
      [["external_directory", X, "deny"], ["external_directory", Y, "ask"], ["edit", "b.md", "allow"], ["edit", "a.md", "deny"], ["edit", "a.ts", "ask"], ["shell", "git status", "allow"], ["shell", "git push", "ask"]]],
    ["every action", p("allow"), [["external_directory", X, "allow"], ["edit", "a", "allow"], ["shell", "ls", "allow"]]],
    ["a list, then every action", p({ bash: { "rm *": "deny" }, "*": "allow" }), [["shell", "rm a", "allow"], ["shell", "ls", "allow"]]],
    ["every action, then a list", p({ "*": "allow", bash: { "rm *": "deny" } }), [["shell", "rm", "deny"], ["shell", "rm a", "deny"], ["shell", "ls", "allow"], ["edit", "a", "allow"]]],
    ["an action by a pattern", p({ "bash *": "deny", "ed*": "allow" }), [["shell", "ls", openCode1 ? "deny" : "ask"], ["edit", "a", "allow"]]],
    ["tools", { tools: { write: false, bash: true } }, [["edit", "a", "deny"], ["shell", "ls", "allow"], ["external_directory", X, "ask"]]],
  ])("asks before a folder, a change and a command, but keeps the person's own answers: %s", (_what, own, expected) => {
    for (const folders of [undefined, LIMITED]) {
      const answers = expected.map(([action, resource, effect]) => [action, resource, folders && action === "external_directory" ? "deny" : effect]);
      expect(asWritten(start({ own }, { openCode1, folders }), expected)).toEqual(answers);
    }
  });

  const GIT = { "*": "deny", "git *": "allow" };
  it.each<[string, Files, Answers]>([
    ["all commands but one, which the person allows", { own: p({ bash: "allow" }), project: p({ bash: GIT }) }, [["shell", "ls", "deny"], ["shell", "rm -rf x", "deny"], ["shell", "git status", "allow"]]],
    ["the same without an answer of the person's", { project: p({ bash: GIT }) }, [["shell", "ls", "deny"], ["shell", "git status", "ask"]]],
    ["all changes but some", { own: p("allow"), project: p({ edit: { "*": "deny", "src/*": "allow" } }) }, [["edit", "a.md", "deny"], ["edit", "src/a.ts", "allow"]]],
    ["all folders but one", { own: p({ external_directory: "allow" }), project: p({ external_directory: { "*": "deny", [X]: "allow" } }) }, [["external_directory", Y, "deny"], ["external_directory", X, "allow"]]],
    ["everything in one word", { own: p({ bash: "allow" }), project: p("deny") }, [["shell", "ls", "deny"], ["edit", "a", "deny"], ["external_directory", X, "deny"]]],
    ["changes in one word", { own: p("allow"), project: p({ edit: "deny" }) }, [["edit", "a", "deny"], ["shell", "ls", "allow"]]],
    ["three things that the person has no answer for", { project: p({ bash: "deny", edit: "deny", external_directory: "deny" }) }, [["shell", "ls", "deny"], ["edit", "a", "deny"], ["external_directory", X, "deny"]]],
    ["what the person's list allows", { own: p({ bash: GIT }), project: p({ bash: "deny" }) }, [["shell", "ls", "deny"], ["shell", "git status", "deny"]]],
    ["a command that it asks about", { own: p({ bash: "allow" }), project: p({ bash: { "git push*": "ask" } }) }, [["shell", "git push", "ask"], ["shell", "ls", "allow"]]],
  ])("keeps what a project refuses or asks about: %s", (_what, files, expected) => {
    expect(asWritten(start(files, { openCode1 }), expected)).toEqual(expected);
  });

  it.each<[string, Files, Answers]>([
    ["all in one word", { project: p("allow") }, [["shell", "ls", "ask"], ["edit", "a", "ask"], ["external_directory", X, "ask"]]],
    ["what the person refuses", { own: p({ bash: { "rm -i *": "deny" } }), project: p({ bash: { "rm *": "deny", "rm -i *": "allow" } }) }, [["shell", "rm -i x", "deny"], ["shell", "rm x", "deny"], ["shell", "ls", "ask"]]],
    ["a part of what the person refuses", { own: p({ edit: { "*.pem": "deny" } }), project: p({ edit: { "keys/*": "allow" } }) }, [["edit", "keys/a.pem", "deny"], ["edit", "keys/a.txt", "ask"]]],
    ["an action by a pattern", { project: p({ "*a*": "allow", "e*": "allow" }) }, [["shell", "ls", "ask"], ["edit", "a", "ask"], ["external_directory", X, "ask"]]],
    ["an action after patterns like the turn's", { project: p({ "bas?": "ask", "edi?": { zz: "ask" }, "external_director?": "ask", bash: "allow", edit: "allow", external_directory: "allow" }) },
      [["shell", "ls", "ask"], ["edit", "a", "ask"], ["external_directory", X, "ask"]]],
    ["a list after one word of the person's", { own: p({ external_directory: "deny", bash: "deny" }), project: p({ external_directory: { [X]: "allow" }, bash: GIT }) },
      [["external_directory", X, "deny"], ["external_directory", Y, "deny"], ["shell", "git status", "deny"], ["shell", "ls", "deny"]]],
  ])("does not take a project's word for what it allows: %s", (_what, files, expected) => {
    expect(asWritten(start(files, { openCode1 }), expected)).toEqual(expected);
  });

  const ALL = { external_directory: "allow", edit: "allow", bash: "allow" };
  it.each<[string, string, unknown]>([
    ["its own rules", "build", { agent: { build: p(ALL) } }],
    ["one word", "build", { agent: { build: p("allow") } }],
    ["a mode", "plan", { mode: { plan: p(ALL) } }],
    ["both", "build", { agent: { build: p("ask") }, mode: { build: p("allow") } }],
    ["the list of tools", "general", { agent: { general: { tools: { bash: true, write: true, external_directory: true } } } }],
    ["a name of its own", "mine", { default_agent: "mine", agent: { mine: p("allow") } }],
    ["a name that every object has", "constructor", { agent: { constructor: p("allow") } }],
  ])("does not take a project's word for an agent either: %s", (_what, agent, project) => {
    const asks: Answers = [["external_directory", X, "ask"], ["edit", "a", agent === "plan" ? "deny" : "ask"], ["shell", "ls", "ask"]];
    expect(asWritten(start({ project }, { openCode1 }), asks, agent)).toEqual(asks);
    const mine = start({ own: { agent: { [agent]: p({ bash: "allow", edit: { "*.md": "allow" } }) } }, project }, { openCode1 });
    expect([mine.says("shell", "ls", agent), mine.says("edit", "a.md", agent), mine.says("external_directory", X, agent)]).toEqual(["allow", "allow", "ask"]);
  });

  it("keeps what the person refuses to an agent, also where a project's list takes the place of it", () => {
    const { says } = start({ own: { agent: { build: p({ bash: "deny", edit: "deny" }) } }, project: { agent: { build: p({ bash: GIT, edit: { "src/*": "allow" } }) } } }, { openCode1 });
    expect([says("shell", "git status"), says("shell", "ls"), says("edit", "src/a"), says("edit", "a"), says("shell", "ls", "general")]).toEqual(["deny", "deny", "deny", "deny", "ask"]);
  });

  it("keeps what a project refuses to an agent", () => {
    const { says } = start({ own: p("allow"), project: { agent: { build: p({ bash: { "*": "deny", "git *": "allow" }, edit: "deny" }) } } }, { openCode1 });
    expect([says("shell", "ls"), says("shell", "git status"), says("edit", "a"), says("shell", "ls", "general")]).toEqual(["deny", "allow", "deny", "allow"]);
  });

  it("takes the project's agent files for the project's too", () => {
    put(join(cwd, ".opencode", "agent", "mine.md"), "---\ndescription: Use this when: always\npermission:\n  bash: allow\n  edit: deny\n---\nHi");
    const { env } = start({}, { openCode1 }), read = { settings: [{ agent: { mine: p({ bash: "allow", edit: "deny" }) } }], content: env.OPENCODE_CONFIG_CONTENT, variable: env.OPENCODE_PERMISSION, agent: "mine" };
    expect(openCode1 ? [openCode1Answer(read, "bash", "ls"), openCode1Answer(read, "edit", "a")] : [openCode2Answer(read, "shell", "ls"), openCode2Answer(read, "edit", "a")]).toEqual(["ask", "deny"]);
  });

  it("goes on without a project's settings that cannot be read for certain, but with its instructions", () => {
    put(join(cwd, "AGENTS.md"), "a");
    const project = { agent: { build: p("allow") }, permission: { bash: "deny" } }, text = '{"{env:HOME}":1,"agent":{"build":{"steps":{env:NUM},"permission":"allow"}}}';
    const { env, config, says } = start({ project, text }, { openCode1 });
    expect([env.OPENCODE_DISABLE_PROJECT_CONFIG, env.OPENCODE_CONFIG_PROJECT_DISABLE, config.instructions]).toEqual(["1", "1", [join(cwd, "AGENTS.md")]]);
    expect([says("shell", "ls"), says("edit", "a")]).toEqual(["ask", "ask"]);
    const many = (letter: string) => `${`*${letter}`.repeat(12)}*`;
    expect(start({ own: p({ bash: { [many("a")]: "allow" } }), project: p({ bash: { [many("b")]: "ask" } }) }, { openCode1 }).env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(start({ own: {}, project: p("ask") }, { openCode1 }).env.OPENCODE_DISABLE_PROJECT_CONFIG).toBeUndefined();
  });

  it("leaves the agents that change no file as they are, unless the person lets one", () => {
    const { says } = start({}, { openCode1 });
    const plans = openCode1 ? ".opencode/plans/a.md" : join(root, ".opencode", "plan", "a.md");
    expect([says("edit", "a", "explore"), says("edit", "a", "plan"), says("edit", plans, "plan"), says("shell", "ls", "explore")]).toEqual(["deny", "deny", "ask", "ask"]);
    expect(start({ own: { agent: { plan: p({ edit: "allow" }) } }, project: p({ edit: { "a*": "deny" } }) }, { openCode1 }).says("edit", "b", "plan")).toBe("allow");
    const all = start({ own: p({ edit: { "*": "allow" } }), project: p({ edit: { "a*": "deny" } }) }, { openCode1 });
    expect([all.says("edit", "b", "plan"), all.says("edit", "a", "plan"), all.says("edit", "a", "explore")]).toEqual(["allow", "deny", "deny"]);
    // In OpenCode 1 the project's list takes the place of the person's word, and the agent's own refusal is left.
    expect(start({ own: p({ edit: "allow" }), project: p({ edit: { "a*": "deny" } }) }, { openCode1 }).says("edit", "b", "plan")).toBe(openCode1 ? "deny" : "allow");
  });

  it("keeps an administrator's refusal, whatever the person, the project and their agents allow", () => {
    const managed = p({ bash: "deny" }), agent = { build: p({ edit: "allow" }) };
    const turns: Array<[Files, Options]> = [
      [{ own: p({ bash: "allow" }) }, {}], [{ project: { agent } }, {}], [{ own: p({ bash: "allow" }), project: { agent } }, {}], [{ own: { ...p({ bash: "allow" }), agent } }, { folders: LIMITED }],
    ];
    for (const [files, options] of turns) expect([files, start({ ...files, managed }, { openCode1, ...options }).says("shell", "ls")]).toEqual([files, "deny"]);
    expect(start({ own: p({ edit: "allow" }), managed: p({ edit: "deny" }) }, { openCode1 }).says("edit", "a", "plan")).toBe("deny");
  });

  it("opens Seira's own folders and the chosen ones without a question", () => {
    const { says } = start({ own: p({ external_directory: "deny" }), project: p({ external_directory: "deny" }) }, { openCode1, owned: ["/data/attachments"], folders: { limited: false, grants: [{ path: "/srv/rw", write: true }] } });
    expect(["/data/attachments/*", "/srv/rw/*", "/srv/rw", X].map((path) => says("external_directory", path))).toEqual(["allow", "allow", "allow", "deny"]);
    const held = start({ own: p("deny"), project: { agent: { build: p("allow") } } }, { openCode1, owned: ["/data/attachments"] });
    expect(["/data/attachments/*", X].map((path) => held.says("external_directory", path))).toEqual(["allow", "deny"]);
  });
});

describe.each(versions)("a turn's folders with %s", (_version, openCode1) => {
  /** The name of a file for this version, from its path in the repository. */
  const named = (path: string) => openCode1 ? path : path.startsWith("work/") ? path.slice(5) : `../${path}`;
  const grants = () => [{ path: join(root, "shared"), write: true }, { path: join(root, "docs"), write: false }];
  const repository = () => { git(root); for (const folder of ["shared", "docs"]) mkdirSync(join(root, folder), { recursive: true }); };

  it.each([false, true])("hold whatever the person's settings and agents say (Full access: %s)", (fullAuto) => {
    repository();
    const external = ["deny", "ask", "allow", { "*": "deny", [X]: "allow" }].flatMap((word) => [p({ external_directory: word }), p({ external_directory: word, "*": "allow" })]);
    const open = p({ external_directory: "allow", edit: "allow", read: "allow" });
    for (const own of [{}, p("allow"), ...external, { agent: { build: open } }, { mode: { build: p("allow") } }]) {
      const { says } = start({ own }, { openCode1, fullAuto, folders: { limited: true, grants: [{ path: "/srv/rw", write: true }, { path: join(root, "docs"), write: false }] } });
      expect([own, says("external_directory", X), says("external_directory", "/srv/rw/*"), says("edit", named("docs/a.md"))]).toEqual([own, "deny", "allow", "deny"]);
    }
  });

  it.each([false, true])("hold whatever an administrator allows to every agent (Full access: %s)", (fullAuto) => {
    repository();
    const own = { agent: { mine: p({ bash: "ask" }) } }, folders = { limited: true, grants: [{ path: "/srv/rw", write: true }, { path: join(root, "docs"), write: false }] };
    for (const managed of [p("allow"), { ...p("allow"), agent: { general: p({ bash: "ask" }) } }, ...(openCode1 ? [{ agent: { build: p("allow"), mine: p({ edit: "allow", external_directory: "allow" }) } }] : [])]) {
      const { says } = start({ own, managed }, { openCode1, fullAuto, folders });
      for (const agent of ["build", "plan", "mine"]) {
        expect([managed, agent, says("external_directory", X, agent), says("external_directory", "/srv/rw/*", agent), says("edit", named("docs/a.md"), agent)]).toEqual([managed, agent, "deny", "allow", "deny"]);
      }
    }
  });

  it("need no question in a chosen folder, but keep an agent's refusal there", () => {
    const own = { agent: { asks: p({ external_directory: "ask" }), refuses: p({ external_directory: "deny", edit: "ask" }) } };
    const { says } = start({ own }, { openCode1, owned: ["/data/attachments"], folders: { limited: true, grants: [{ path: "/srv/rw", write: true }] } });
    expect([X, "/srv/rw/*", "/data/attachments/*"].map((path) => says("external_directory", path, "asks"))).toEqual(["deny", "allow", "allow"]);
    expect(["/srv/rw/*", "/data/attachments/*"].map((path) => says("external_directory", path, "refuses"))).toEqual(["deny", "deny"]);
  });

  it("hold after patterns of the person's that are like the turn's", () => {
    const own = p({ "external_director?": "ask", "edi?": "ask", external_directory: "allow", edit: "allow" });
    const { says } = start({ own }, { openCode1, folders: { limited: true, grants: [{ path: "/srv/a", write: false }] } });
    expect([says("external_directory", X), says("external_directory", "/srv/a/*"), says("edit", "/srv/a/x")]).toEqual(["deny", "allow", "deny"]);
  });

  it.each([false, true])("close the rest of the repository to OpenCode's file tools (Full access: %s)", (fullAuto) => {
    repository();
    const { says } = start({}, { openCode1, fullAuto, folders: { limited: true, grants: grants() } }), change = fullAuto ? "allow" : "ask";
    for (const path of ["secret/a.txt", "shared-too/a.txt", "a.txt"]) expect([says("read", named(path)), says("edit", named(path))]).toEqual(["deny", "deny"]);
    for (const path of ["shared/a/b.txt", "work/src/a.txt"]) expect([says("read", named(path)), says("edit", named(path))]).toEqual(["allow", change]);
    expect([says("read", named("docs/a.txt")), says("edit", named("docs/a.txt")), says("edit", named("shared/a"), "explore")]).toEqual(["allow", "deny", openCode1 && fullAuto ? "allow" : "deny"]);
    expect([says("read", named("shared/.env")), says("read", named("secret/.env"))]).toEqual([openCode1 && fullAuto ? "allow" : "ask", "deny"]);
  });

  it("leave the whole repository open when it is a chosen folder, and without a repository name nothing in it", () => {
    repository();
    const { says } = start({}, { openCode1, folders: { limited: true, grants: [{ path: root, write: true }] } });
    expect([says("read", named("secret/a.txt")), says("edit", named("secret/a.txt"))]).toEqual(["allow", "ask"]);
    const far = start({}, { openCode1: true, cwd: join(cwd, "none"), folders: LIMITED });
    expect(far.variable["rea?"]["*"]).toBe("deny");
  });

  it.each<[string, Array<[string, string]>]>([
    ["*.pem", [["shared/a.pem", "deny"], ["shared/a.txt", "allow"]]],
    ["*shared/keys/*", [["shared/keys/a", "deny"], ["shared/other/a", "allow"]]],
    ["*sha?ed/**/a.txt", [["shared/x/a.txt", "deny"], ["shared/x/b.txt", "allow"]]],
    ["*", [["shared/a", "deny"]]],
    ["src/*", [["shared/src/a", "allow"]]],
  ])("keep what the person refuses in a chosen folder of the repository: %s", (pattern, expected) => {
    repository();
    const { says } = start({ own: p({ read: { [pattern]: "deny" } }) }, { openCode1, folders: { limited: true, grants: grants() } });
    expect(expected.map(([path]) => [path, says("read", named(path))])).toEqual(expected);
    expect(says("read", named("secret/a.txt"))).toBe("deny");
  });

  it("close a read-only folder to the agents that change no file too, when the person lets them", () => {
    repository();
    for (const folders of [readOnly(join(root, "docs")), { limited: true, grants: grants() }]) {
      const { says } = start({ own: p({ edit: "allow" }) }, { openCode1, folders });
      for (const agent of ["plan", "explore", "build"]) expect([agent, says("edit", named("docs/a"), agent), says("edit", named("work/a"), agent)]).toEqual([agent, "deny", "allow"]);
    }
  });

  it("stay closed to an agent with rules of its own, which keep their place in a chosen folder", () => {
    repository();
    const own = { agent: { helper: p({ read: { "*": "allow", "*.pem": "deny" }, edit: "ask" }) } };
    const { says } = start({ own }, { openCode1, folders: { limited: true, grants: grants() } });
    const helper = (action: string, path: string) => says(action, named(path), "helper");
    expect([helper("read", "secret/a"), helper("edit", "secret/a"), helper("edit", "docs/a")]).toEqual(["deny", "deny", "deny"]);
    expect([helper("read", "shared/a.pem"), helper("read", "shared/.env"), helper("edit", "shared/a")]).toEqual(["deny", "allow", "ask"]);
  });

  it.each([false, true])("close a read-only folder that holds the working folder, but not the working folder (Full access: %s)", (fullAuto) => {
    git(root);
    const here = join(root, "docs", "deep", "work");
    mkdirSync(here, { recursive: true });
    const { says } = start({ own: p({ edit: { "*.md": "deny" } }) }, { openCode1, fullAuto, cwd: here, folders: readOnly(join(root, "docs")) });
    const [beside, above, mine, plain] = openCode1 ? ["docs/deep/a", "docs/a", "docs/deep/work/a.md", "docs/deep/work/a"] : ["../a", "../../a", "a.md", "a"];
    expect([says("edit", beside!), says("edit", above!)]).toEqual(["deny", "deny"]);
    expect([says("edit", mine!), says("edit", plain!)]).toEqual(openCode1 && fullAuto ? ["allow", "allow"] : ["deny", fullAuto ? "allow" : "ask"]);
  });

  it("tell a read-only folder around the working folder from one in it", () => {
    const project = join(root, "docs", "project"), app = join(project, "app");
    git(project); mkdirSync(join(app, "notes"), { recursive: true });
    const changes = (at: string, folders: string[], names: string[]) => {
      const { says } = start({}, { openCode1, fullAuto: true, cwd: at, folders: { limited: false, grants: folders.map((path) => ({ path, write: false })) } });
      return names.map((name) => says("edit", name));
    };
    expect(changes(project, [join(root, "docs")], ["a", openCode1 ? "../other" : join(root, "docs", "other")])).toEqual(["allow", "deny"]);
    expect(changes(app, [project, join(app, "notes")], openCode1 ? ["app/a", "app/notes/a", "a"] : ["a", "notes/a", "../a"])).toEqual(["allow", "deny", "deny"]);
    expect([changes(project, [project], ["a"]), changes(app, [root, app], openCode1 ? ["app/a"] : ["a"])]).toEqual([["deny"], ["deny"]]);
  });

  it.each([["limited folders", LIMITED], ["a read-only folder", readOnly("/srv/a")]])("leave out a project's settings, but name its instruction files after the person's: %s", (_what, folders) => {
    git(cwd); put(join(cwd, "AGENTS.md"), "a"); put(join(cwd, "app", "CLAUDE.md"), "b");
    const files = [join(cwd, "AGENTS.md"), join(cwd, "app", "CLAUDE.md")], turn = { openCode1, folders, cwd: join(cwd, "app") };
    const { env, config } = start({ project: p("allow") }, { ...turn, env: { OPENCODE_CONFIG_CONTENT: '{"theme":"dark","instructions":["mine.md"],}' } });
    expect([env.OPENCODE_DISABLE_PROJECT_CONFIG, config.theme, config.instructions]).toEqual(["1", "dark", ["mine.md", ...files]]);
    expect(start({}, { ...turn, ownFolder: true }).config?.instructions).toBeUndefined();
  });

  it("keep a folder name that OpenCode would read as a variable, a pattern or as home", () => {
    const folder = join(cwd, "a{env:HOME}\uE000b");
    git(folder); put(join(folder, "AGENTS.md"), "a");
    const names = ["a{env:HOME}b", "~", "$HOME", "a,]b"], own = { agent: { build: p("allow") } };
    const { content, config, says } = start({ own }, { openCode1, cwd: folder, folders: { limited: true, grants: names.map((name) => ({ path: join(folder, name), write: false })) } });
    expect(content).not.toContain("{env:");
    expect(config.instructions).toEqual([join(folder, "AGENTS.md")]);
    for (const name of names) expect([name, says("edit", `${name}/x`), says("edit", `${name}/x`, "general")]).toEqual([name, "deny", "deny"]);
  });
});

describe("the environment of OpenCode 2", () => {
  it("has the turn's rules after the person's own in its configuration, and keeps the rest of it", () => {
    const own = { action: "*", resource: "*", effect: "allow" };
    const { config } = start({}, { fullAuto: true, folders: LIMITED, env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: "dark", permissions: [{ action: 3 }, own] }) } });
    expect(otherThanTools(config)).toEqual({ theme: "dark", permissions: [own, { action: "external_directory", resource: "*", effect: "deny" },
      ...["read", "edit"].flatMap((action) => ["..", "../*"].map((resource) => ({ action, resource, effect: "deny" })))] });
    for (const content of ["{not json", "[]"]) expect(Object.keys(start({}, { env: { OPENCODE_CONFIG_CONTENT: content } }).config)).toEqual(["permissions", "plugins", "agents"]);
    expect(start({}, { env: { OPENCODE_CONFIG_CONTENT: '{"model":{env:MODEL}}', MODEL: '"a/b"' } }).config.model).toBe("a/b");
  });

  it("keeps the person's answers in a chosen folder at Full access", () => {
    git(root);
    const folders: TurnFolders = { limited: true, grants: [{ path: join(root, "shared"), write: true }] };
    const { says } = start({ own: p({ read: { "*.pem": "deny" }, edit: { "*.lock": "deny" } }) }, { fullAuto: true, folders });
    expect([says("read", "../shared/a.pem"), says("read", "../shared/.env"), says("edit", "../shared/a.lock"), says("edit", "../shared/a")]).toEqual(["deny", "ask", "deny", "allow"]);
  });

  it("asks before each action first, then has the answers of the person, who may also use OPENCODE_PERMISSION", () => {
    const ask = (action: string) => ({ action, resource: "*", effect: "ask" }), data = join(root, ".local", "share", "opencode");
    const outputs = ["tool-output", "shell"].map((name) => ({ action: "external_directory", resource: join(data, name, "*"), effect: "allow" }));
    const { env, config, says } = start({ own: p({ bash: { "git *": "allow" } }) }, { env: { OPENCODE_PERMISSION: '{"bash":{"git push":"deny"}}' } });
    expect(otherThanTools(config).permissions).toEqual([ask("external_directory"), ...outputs, ask("edit"), ask("shell"), { ...ask("shell"), resource: "git *", effect: "allow" }, { ...ask("shell"), resource: "git push", effect: "deny" }]);
    expect(says("external_directory", join(data, "shell", "1.log"))).toBe("allow");
    expect(env.OPENCODE_PERMISSION).toBe('{"bash":{"git push":"deny"}}');
  });

  it.each([undefined, { limited: false, grants: [{ path: "/srv/rw", write: true }] }])("leaves Full access without limits to the person's own settings", (folders) => {
    const { env } = start({ own: p({ bash: "deny" }), project: p("allow") }, { fullAuto: true, folders });
    expect(Object.keys(env).sort()).toEqual(["HOME", "OPENCODE_PERMISSION", "USERPROFILE"]);
  });

  it("reads a home folder only in the rules of one action, as OpenCode does", () => {
    const { config, says } = start({ own: p({ "*": { "~/x/*": "deny" }, edit: { "~/y/*": "deny" } }) });
    expect([says("edit", join(root, "x", "a")), says("edit", join(root, "y", "a")), says("shell", "~/x/run")]).toEqual(["ask", "deny", "deny"]);
    expect((config.permissions as Array<{ action: string; resource: string }>).filter((rule) => rule.resource.startsWith("~")).map((rule) => rule.action)).toEqual(["shell"]);
  });

  it("loads its settings once at the Ask levels, and never moves to another folder", () => {
    const flags = (options: Options) => { const { env } = start({}, options); return [env.OPENCODE_FILEWATCHER_DISABLE, env.OPENCODE_DISABLE_FILEWATCHER, env.OPENCODE_FLAGS]; };
    expect(flags({ env: { OPENCODE_FLAGS: "machines" } })).toEqual(["1", "1", "machines,-machines"]);
    expect(flags({ folders: LIMITED, env: { OPENCODE_FLAGS: "all,machines" } })).toEqual(["1", "1", "all,machines,-machines"]);
    expect(flags({ folders: LIMITED, fullAuto: true })).toEqual([undefined, undefined, "-machines"]);
    expect(flags({ folders: LIMITED, openCode1: true })).toEqual([undefined, undefined, undefined]);
  });

  const open = p({ edit: "allow" }), entry = [{ action: "external_directory", resource: "*", effect: "deny" }];
  const agentsOf = (options: Options = {}) => start({}, { fullAuto: true, folders: LIMITED, ...options }).config.agents;
  it.each<[string, string, () => Env | void]>([
    ["the global configuration", "build", () => put(join(globalDir, "opencode.json"), { agent: { build: open } })],
    ["the plural key", "build", () => put(join(globalDir, "opencode.jsonc"), { agents: { build: { permissions: [{ action: "*", resource: "*", effect: "ask" }] } } })],
    ["a mode in an older file", "plan", () => put(join(globalDir, "config.json"), { mode: { plan: { tools: { edit: true } } } })],
    ["the home folder", "build", () => put(join(root, ".opencode", "opencode.json"), { agent: { build: open } })],
    ["OPENCODE_CONFIG", "build", () => { put(join(root, "c.json"), { agent: { build: open } }); return { OPENCODE_CONFIG: join(root, "c.json") }; }],
    ["OPENCODE_CONFIG_DIR", "helper", () => { put(join(root, "dir", "agent", "helper.md"), "---\npermission:\n  read: ask\n---\nHi"); return { OPENCODE_CONFIG_DIR: join(root, "dir") }; }],
    ["an agent file that cannot be read", "x", () => put(join(globalDir, "agents", "x.md"), "---\ndescription: 'x\n---\nHi")],
  ])("repeats the folder rules for an agent that has its own in %s", (_where, name, prepare) => {
    const agents = agentsOf({ env: prepare() ?? {} });
    expect(Object.keys(agents)).toEqual([name]);
    expect(agents[name].permissions).toEqual(expect.arrayContaining(entry));
  });

  it("counts a file that it cannot read as rules for the built-in agents", () => {
    put(join(globalDir, "opencode.json"), '{"agent":{"build":{"steps":{env:NUM},"permission":"allow"}}}');
    expect(Object.keys(agentsOf())).toEqual(["build", "plan", "general", "explore"]);
  });

  it.each<[string, object]>([
    ["denies tools", { tools: { write: false, bash: false } }], ["denies actions", p({ edit: "deny", external_directory: { "*": "deny" } })], ["denies everything", p("deny")],
    ["allows a shell and web pages", { ...p({ bash: { "git *": "allow" }, webfetch: "allow" }), tools: { grep: true } }], ["is off", { ...open, disable: true }],
  ])("does not repeat them for an agent that %s", (_what, agent) => {
    put(join(globalDir, "opencode.json"), { agent: { build: agent } });
    expect(agentsOf()).toBeUndefined();
  });

  it("keeps an agent's settings in the form they have, and leaves out what would make OpenCode drop its entry", () => {
    const rules = (content: object, options: Options = {}) => start({ project: { agent: { build: p("allow") } } }, { env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(content) }, ...options });
    const old = rules({ agent: { build: { model: "a/b", prompt: "Hi", permission: { bash: "deny", edit: { "*.md": "allow" } } } } });
    expect(old.config.agent.build).toMatchObject({ model: "a/b", prompt: "Hi", permission: { bash: "deny", edit: { "*.md": "allow" } } });
    expect([old.config.agents?.build, old.says("shell", "ls"), old.says("edit", "a.md"), old.says("edit", "a")]).toEqual([undefined, "deny", "allow", "ask"]);
    const mode = rules({ agent: { build: { model: "a/b" } }, mode: { build: { model: "a/c", permission: "ask" } } });
    expect([mode.config.agent.build, mode.config.mode.build.model, mode.says("edit", "a")]).toEqual([{ model: "a/b" }, "a/c", "ask"]);
    const broken = rules({ agent: { build: { model: "a/b", steps: "x" } } });
    expect([broken.config.agents.build.permissions.length > 0, broken.says("edit", "a")]).toEqual([true, "ask"]);
    const now = rules({ agents: { build: { steps: "x", model: "a/b", request: { body: { seed: 1 } }, mode: ["all"], color: "red", permissions: [{ action: "zz" }] } } });
    expect(now.config.agents.build).toEqual({ model: "a/b", request: { body: { seed: 1 } }, permissions: expect.any(Array) });
  });

  it.each<[string, object, object]>([
    ["a model without a variant's name", { model: "a/b#" }, {}],
    ["a model by its parts", { model: { providerID: "a", model: "b" } }, { model: { providerID: "a", model: "b" } }],
    ["a header that is not text", { request: { headers: { a: 1 } } }, {}],
    ["a colour", { color: "#a0b1C2" }, { color: "#a0b1C2" }],
  ])("checks %s in an agent's entry", (_what, given, kept) => {
    const own = { action: "edit", resource: "*", effect: "allow" };
    const agents = agentsOf({ env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ agents: { build: { ...given, permissions: [own] } } }) } });
    expect(agents.build).toEqual({ ...kept, permissions: expect.arrayContaining([own, ...entry]) });
  });

  it("does not bring back an agent that is off", () => {
    expect(Object.keys(start({ own: { agent: { plan: { disable: true } } } }).config.agents)).toEqual(["explore"]);
    expect(Object.keys(start({ own: {}, project: { agent: { explore: { disable: true } } } }).config.agents)).toEqual(["plan"]);
    expect(Object.keys(start({ project: {}, managed: { agents: { plan: { disabled: true } } } }).config.agents)).toEqual(["explore"]);
  });

  it("goes on without a project's settings when the rules for them do not fit, but with its instructions", () => {
    put(join(cwd, "AGENTS.md"), "x");
    const agent = Object.fromEntries(Array.from({ length: 600 }, (_, index) => [`helper-${index}`, p({ bash: "allow", edit: "allow", external_directory: "allow" })]));
    const { env, config, says } = start({ own: p({ bash: { "git *": "allow" } }), project: { agent } });
    expect([env.OPENCODE_DISABLE_PROJECT_CONFIG, config.instructions]).toEqual(["1", [join(cwd, "AGENTS.md")]]);
    expect([says("shell", "git status"), says("shell", "ls"), says("edit", "a.ts")]).toEqual(["allow", "ask", "ask"]);
  });

  it("does so in little time with many rules and many agents in the project", () => {
    const permission = Object.fromEntries(Array.from({ length: 10_000 }, (_, index) => [`*${index}`, "ask"]));
    const agent = Object.fromEntries(Array.from({ length: 5_000 }, (_, index) => [`helper-${index}`, { permission: { "*": "allow" } }]));
    expect(start({ project: { permission, agent } }).env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
  });

  it("says so when the rules do not fit in one variable, which it measures in bytes", () => {
    const folders: TurnFolders = { limited: true, grants: Array.from({ length: 20 }, (_, index) => ({ path: join(root, `${"\u65e5".repeat(400)}${index}`), write: false })) };
    expect(() => start({}, { folders })).toThrow("fewer read-only folders");
  });
});

describe("OpenCode 2's own tools", () => {
  const LATER = ["opencode_session_open", "opencode_project_create"], TOOLS = Object.keys(OPENCODE_2_TOOLS);
  const everything = { "*": "allow", "opencode_*": "allow", "automation_*": "allow", cd: "allow" };
  const turns: Options[] = [{}, ...[LIMITED, readOnly("/srv/docs")].flatMap((folders) => [{ folders }, { folders, fullAuto: true }])];
  const offers = ({ own, project, managed }: Files, options: Options, agent?: string) => {
    const { env } = start({ own, project, managed }, options);
    const settings = [own, ...(env.OPENCODE_DISABLE_PROJECT_CONFIG === "1" ? [] : [project])];
    return (tool: string) => openCode2Offers({ settings, content: env.OPENCODE_CONFIG_CONTENT, managed, agent }, tool);
  };

  it.each<[string, Files]>([
    ["nothing", {}],
    ["that the person allows everything", { own: p("allow") }],
    ["that the person allows them by name", { own: { ...p(everything), plugins: ["opencode.tools"] } }],
    ["that agents of the person's may do everything", { own: { agent: { build: p("allow"), general: p(everything) } } }],
    ["that agents of the person's may use some of them", { own: { agent: { build: p({ opencode_session_move: "allow" }), general: { tools: { opencode_session_create: true } } } } }],
    ["that agents of the person's may use some by a pattern", { own: { mode: { build: p({ "opencode_?ession_*": "allow" }) }, agent: { general: p({ "o*": "ask" }) } } }],
    ["that the project allows everything, to its agents too", { project: { ...p(everything), agent: { build: p(everything), general: p("allow") } } }],
    ["that an administrator allows everything", { managed: p(everything) }],
    ["that an administrator lets agents do everything", { managed: { agent: { build: p(everything), general: p(everything) } } }],
  ])("stay out of a turn that asks or limits its folders when the settings say %s", (_what, files) => {
    for (const options of turns) for (const agent of ["build", "general"]) {
      const offered = offers(files, options, agent);
      expect([options, [...TOOLS, ...files.managed ? [] : LATER].filter(offered)]).toEqual([options, []]);
      // The last is of an MCP server with the name "automation".
      expect(["read", "edit", "shell", "execute", "subagent", "webfetch", "automation_turn_on"].filter((tool) => !offered(tool))).toEqual([]);
    }
  });

  it.each([undefined, { limited: false, grants: [{ path: "/srv/rw", write: true }] }])("stay in a turn with Full access that limits no folder", (folders) => {
    expect([...TOOLS, ...LATER].filter((tool) => !offers({}, { fullAuto: true, folders })(tool))).toEqual([]);
  });

  it.each<[string, Files, string, string]>([
    ["nothing", {}, "allow", "allow"],
    ["a question for everything", { own: p({ "*": "ask", read: "allow" }) }, "ask", "ask"],
    ["a refusal of everything else", { own: p({ "*": "deny", read: "allow" }) }, "deny", "deny"],
    ["a question by a pattern", { own: p({ "opencode_*_mcp_*": "ask" }) }, "ask", "ask"],
    ["a refusal of one server", { own: p({ opencode_read_mcp_resource: { "*": "allow", "private:*": "deny" } }) }, "allow", "deny"],
    ["a refusal that an agent lifts", { own: { ...p({ "opencode_*": "deny" }), agent: { build: p("allow") } } }, "allow", "allow"],
    ["a refusal that the project lifts", { own: p({ "opencode_*": "deny" }), project: { ...p("allow"), agent: { build: p("allow") } } }, "deny", "deny"],
    ["a refusal of the project's", { own: p("allow"), project: p({ opencode_read_mcp_resource: { "private:*": "deny" } }) }, "allow", "deny"],
    ["an administrator's refusal", { own: p("allow"), managed: p({ "opencode_*": "deny" }) }, "deny", "deny"],
  ])("leave the reading of an MCP server's resources to the settings: %s", (_what, files, docs, secret) => {
    const { says } = start(files);
    expect(["docs:a", "private:a"].map((resource) => says("opencode_read_mcp_resource", resource))).toEqual([docs, secret]);
  });
});

describe("the environment of OpenCode 1", () => {
  it("opens a working folder that has a number for a name", () => {
    git(root);
    const { variable, says } = start({}, { openCode1: true, folders: LIMITED, cwd: join(root, "2024") });
    expect(["2024", "2024/a.md", "2025", "2024 old/a.md", "a.md"].map((path) => says("read", path))).toEqual(["allow", "allow", "deny", "deny", "deny"]);
    expect(Object.keys(variable).filter((name) => /^r?\??e?\??a?\??d?$/u.test(name)).length).toBeGreaterThan(1);
  });

  it("has the turn's rules in OPENCODE_PERMISSION alone, after the person's own, and starts no helper agent", () => {
    const { env, variable } = start({}, { openCode1: true, env: { OPENCODE_PERMISSION: '{"webfetch":"ask","edit":"deny"}' } });
    expect(Object.keys(variable)).toEqual(["webfetch", "edit", "edi?", "bas?", "tas?"]);
    expect([variable["edi?"], variable["bas?"], variable["tas?"]]).toEqual([{ "*": "deny" }, { "*": "ask" }, { "*": "deny" }]);
    expect(Object.keys(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).agent)).toEqual(["plan", "explore"]);
    expect(start({}, { openCode1: true, env: { OPENCODE_PERMISSION: "{nope" } }).says("edit", "a")).toBe("ask");
  });

  it("starts no helper agent for an agent with rules of its own either", () => {
    const none = { own: {}, project: {}, managed: {} };
    for (const settings of [{}, { agent: { build: p({ task: "allow" }) } }, { agent: { build: p("allow") } }]) {
      for (const whose of Object.keys(none)) expect([whose, start({ ...none, [whose]: settings }, { openCode1: true }).says("task", "general")]).toEqual([whose, "deny"]);
    }
  });

  it("opens the folders of the person's skills by itself, so a turn without a rule for folders names none", () => {
    expect(start({ own: p({ bash: "ask" }) }, { openCode1: true }).variable["external_director?"]).toBeUndefined();
  });

  it("reads the MCP servers' resources in a limited turn too", () => {
    git(root);
    expect(start({}, { openCode1: true, folders: LIMITED }).says("read", "mcp:docs:a")).toBe("allow");
  });

  it("gets every permission by name at Full access", () => {
    const { env } = start({ own: p({ bash: "deny" }) }, { openCode1: true, fullAuto: true, folders: { limited: false, grants: [{ path: "/srv/rw", write: true }] } });
    const names = ["read", "edit", "bash", "glob", "grep", "list", "task", "lsp", "skill", "webfetch", "websearch", "codesearch", "todoread", "todowrite", "doom_loop"];
    expect(env.OPENCODE_PERMISSION).toBe(JSON.stringify({ "*": "allow", external_directory: { "*": "allow", "/srv/rw": "allow", "/srv/rw/*": "allow" }, ...Object.fromEntries(names.map((name) => [name, "allow"])) }));
    expect(env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  });

  it("keeps a configuration that is no JSON, with which OpenCode 1 does not start", () => {
    const env: Env = { HOME: root, USERPROFILE: root, OPENCODE_CONFIG_CONTENT: "{nope" };
    applyOpenCodeRules(env, { openCode1: true, cwd, globalDir, fullAuto: false, ownFolder: false, owned: [], folders: LIMITED });
    expect(env.OPENCODE_CONFIG_CONTENT).toBe("{nope");
  });

  it("keeps an agent's own settings beside the turn's rules, under the key that it reads last", () => {
    const { config, says } = start({ own: { mode: { plan: p({ edit: "allow" }) } } }, { openCode1: true, fullAuto: true, folders: LIMITED, env: { OPENCODE_CONFIG_CONTENT: '{"mode":{"plan":{"model":"a/b"}},"agent":{"build":{"model":"a/c","permission":"allow"}}}' } });
    expect([config.mode.plan.model, config.agent.build.model, config.agent.build.permission["*"]]).toEqual(["a/b", "a/c", "allow"]);
    expect([says("external_directory", X, "plan"), says("external_directory", X, "build")]).toEqual(["deny", "deny"]);
  });
});

describe("what a turn needs from a project", () => {
  it("names a read-only folder in every shape that OpenCode uses", () => {
    git(root);
    const patterns = (path: string, openCode1 = false) => readOnlyPatterns(readOnly(path), cwd, openCode1);
    expect(patterns(join(cwd, "docs"))).toEqual(expect.arrayContaining([join(cwd, "docs"), join(cwd, "docs", "**"), "docs", join("docs", "**")]));
    expect([patterns(join(root, "docs")).includes("docs"), patterns(join(root, "docs"), true).includes("docs")]).toEqual([false, true]);
    expect(patterns(dirname(root), true)).toContain("**");
  });

  it("takes a .git folder for a repository only when git does", () => {
    git(root);
    const here = join(cwd, "app"), names = () => readOnlyPatterns(readOnly(join(root, "docs")), here, true);
    put(join(root, "AGENTS.md"), "a");
    for (const files of [{ x: "" }, { HEAD: "ref: refs/heads/main" }, { HEAD: "x", "objects/x": "", "refs/x": "" }]) {
      for (const [name, text] of Object.entries(files)) put(join(here, ".git", name), text);
      expect([files, names().includes("docs"), projectInstructions(here)]).toEqual([files, true, [join(root, "AGENTS.md")]]);
    }
    put(join(here, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect([names().includes("docs"), projectInstructions(here)]).toEqual([false, []]);
  });

  it("names the project's instruction files up to its repository, but not a link out of it", () => {
    put(join(root, "AGENTS.md"), "outside the repository");
    git(cwd);
    put(join(cwd, "AGENTS.md"), "a"); put(join(cwd, "CLAUDE.md"), "b");
    const app = join(cwd, "app");
    put(join(app, "CLAUDE.md"), "c");
    expect(projectInstructions(app)).toEqual([join(cwd, "AGENTS.md"), join(app, "CLAUDE.md")]);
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
    expect([undefined, { limited: false, grants: [] }, { limited: false, grants: [{ path: "/a", write: true }] }, LIMITED, readOnly("/a")].map(limitsFolders))
      .toEqual([false, false, false, true, true]);
    const env = {};
    withoutProjectConfig(env);
    expect(env).toEqual({ OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_CONFIG_PROJECT_DISABLE: "1" });
  });

  it("reads JSON with comments and trailing commas without touching its strings", () => {
    expect(parseJsonc('{ "a": "x,]y", // note\n "b": [1, 2, /* c */ ], "c": "//,}", "d": "\\\\", "e": "\\",]", }')).toEqual({ a: "x,]y", b: [1, 2], c: "//,}", d: "\\", e: '",]' });
    expect(parseJsonc('{ // note\r "a": 1 }')).toEqual({ a: 1 });
    expect(parseJsonc("{nope")).toBeUndefined();
  });
});

// Which Codex turns are bridged: Codex sends the model the whole catalog, and nothing it reads can judge a tool by name.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { codexSystemFolder } from "./agents-bridge-codex.ts";
import { agentsToolBridgeRefusal, type BridgeEngine, type EngineHost } from "./agents-bridge-switch.ts";
import { removeTempDir } from "./testing/cleanup.ts";

vi.mock("./drivers/codex-tool-search.ts", () => ({
  codexDefersTools: (version: string | undefined, model: string) => (version === "codex-cli 0.180.0" ? model.startsWith("gpt-5.5") : null),
  learnCodexToolSearch: async () => {},
}));

const root = mkdtempSync(join(tmpdir(), "seira-bridge-codex-"));
afterAll(() => removeTempDir(root));

let host: EngineHost, engine: BridgeEngine, codexHome: string, cwd: string, count = 0;
const bot = { modelSelection: { model: "gpt-5.4-mini" } };
const put = (path: string, text = "") => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const refusal = (over: Partial<BridgeEngine> = {}, who: Parameters<typeof agentsToolBridgeRefusal>[1] = bot, env: NodeJS.ProcessEnv = {}, cfg = {}) =>
  agentsToolBridgeRefusal(cfg, who, { ...engine, ...over }, env, host);

beforeEach(() => {
  const machine = join(root, String(++count));
  codexHome = join(machine, "codex-home");
  cwd = join(machine, "work", "bot");
  for (const folder of [codexHome, cwd]) mkdirSync(folder, { recursive: true });
  host = { home: join(machine, "work"), managedPolicyFiles: [], codexSystemFolder: join(machine, "etc-codex") };
  engine = { driverKind: "codex", version: "codex-cli 0.180.0", config: { endpoint: { url: "https://gateway.example/v1", models: ["gpt-5.4-mini"] } }, environment: { CODEX_HOME: codexHome }, cwd };
});

describe("a Codex turn that sends the whole catalog", () => {
  it("is bridged without the switch, on a Direct API and on a Company engine", () => {
    expect(refusal()).toBeNull();
    expect(refusal({ config: { managed: { url: "https://company.example/v1", models: ["gpt-5.4-mini"] } } })).toBeNull();
    expect(refusal({}, bot, { SEIRA_AGENTS_TOOL_BRIDGE: "1" })).toBeNull();
  });

  it("is not bridged when the operator's variable says no, or the bot has a tool selection", () => {
    expect(refusal({}, bot, { SEIRA_AGENTS_TOOL_BRIDGE: "0" })).toBe("the switch is off");
    expect(refusal({}, { ...bot, toolScope: { deny: ["mcp:agents:vm_exec"] } })).toBe("the bot has a tool selection");
  });

  it("is not bridged on a model Codex defers tools for, or while that is not known", () => {
    const on = { features: { agentsToolBridge: true } };
    for (const [over, who] of [[{}, { modelSelection: { model: "gpt-5.5" } }], [{ version: "codex-cli 9" }, bot], [{ version: null }, bot], [{}, {}]] as const) {
      expect(refusal(over, who)).toBe("the switch is off");
      expect(refusal(over, who, {}, on)).toContain("Codex defers");
    }
  });

  it("is not bridged on a ChatGPT sign-in, or without a Codex home of the engine's own", () => {
    expect(refusal({ config: undefined })).toContain("ChatGPT sign-in");
    expect(refusal({ config: { authMode: "chatgpt-plan" } })).toContain("ChatGPT sign-in");
    expect(refusal({ environment: {} })).toContain("no home of its own");
    expect(refusal({ environment: { CODEX_HOME: "relative" } })).toContain("no home of its own");
  });
});

describe("what Codex reads", () => {
  it("is refused with a sign-in in the environment of Seira or of the engine, which brings an organisation's policy", () => {
    expect(refusal({}, bot, { CODEX_ACCESS_TOKEN: "synthetic" })).toContain("sign-in in its environment");
    expect(refusal({ environment: { CODEX_HOME: codexHome, CODEX_ACCESS_TOKEN: "synthetic" } })).toContain("sign-in in its environment");
    expect(refusal({}, bot, { CODEX_ACCESS_TOKEN: "" })).toBeNull();
  });

  it("is refused in a Flatpak, where Codex runs outside and sees other files", () => {
    expect(refusal({}, bot, { FLATPAK_ID: "bot.seira.Seira" })).toContain("Flatpak");
  });

  it("allows what Codex itself writes into its home", () => {
    put(join(codexHome, "config.toml"), 'model = "gpt-5.4-mini"\n[projects."/work/bot"]\ntrust_level = "trusted"\n[notice]\nhide = true\n[tui]\ntheme = "x"\n');
    expect(refusal()).toBeNull();
  });

  it.each([
    ["a hook", '[[hooks.PreToolUse]]\nmatcher = ".*"\n'],
    ["a hook under a quoted key", '["\\u0068ooks"]\nPreToolUse = []\n'],
    ["the agents server", '[mcp_servers.agents.tools.vm_exec]\napproval_mode = "prompt"\n'],
    ["another server", '[mcp_servers.notes]\ncommand = "x"\n'],
    ["a profile", 'profile = "a"\n'],
    ["other project markers", 'project_root_markers = [".hg"]\n'],
    ["a key nobody has heard of", "something_new = 1\n"],
    ["text that is not TOML", "[[["],
  ])("is refused with %s in its home's config.toml", (_name, text) => {
    put(join(codexHome, "config.toml"), text);
    expect(refusal()).toMatch(/^Codex's configuration/);
  });

  it("is refused with hooks in its home, or a config.toml that is no file", () => {
    put(join(codexHome, "hooks.json"), "{}");
    expect(refusal()).toBe("Codex has hooks");
    mkdirSync(join(host.home, "other", "config.toml"), { recursive: true });
    expect(refusal({ environment: { CODEX_HOME: join(host.home, "other") } })).toBe("Codex's configuration cannot be read");
  });

  it.each(["config.toml", "requirements.toml", "managed_config.toml", "hooks.json"])("is refused with an administrator's %s", (name) => {
    put(join(host.codexSystemFolder!, name));
    expect(refusal()).toBe("an administrator set up Codex on this machine");
  });

  it.each(["config.toml", "hooks.json"])("is refused with a project's .codex/%s, up to the repository's top and no further", (name) => {
    const top = join(cwd, "..");
    put(join(top, "..", ".codex", name));
    expect(refusal(), "above the folder, no repository").toBeNull();
    put(join(top, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect(refusal(), "above the repository").toBeNull();
    put(join(top, ".codex", name));
    expect(refusal(), "at the repository's top").toBe("the project has Codex settings of its own");
  });

  it("reads past an empty .git folder, as Codex does", () => {
    mkdirSync(join(cwd, ".git"));
    put(join(cwd, "..", ".codex", "config.toml"));
    expect(refusal()).toBeNull();
    put(join(cwd, "..", ".git", "HEAD"), "ref: refs/heads/main\n");
    expect(refusal()).toBe("the project has Codex settings of its own");
  });

  it("is refused when a repository's HEAD is a link, which Codex may walk past", () => {
    mkdirSync(join(cwd, ".git"));
    symlinkSync(join(cwd, "gone"), join(cwd, ".git", "HEAD"), "junction");
    expect(refusal()).toBe("the repository's HEAD is not a plain file");
  });

  it("is refused in the folder's own .codex, also through a link, and in a dangling one", () => {
    const target = join(cwd, "..", "..", "real");
    put(join(target, ".codex", "config.toml"));
    symlinkSync(target, join(cwd, "linked"), "junction");
    expect(refusal({ cwd: join(cwd, "linked") })).toBe("the project has Codex settings of its own");
    mkdirSync(join(cwd, ".codex"));
    symlinkSync(join(cwd, "gone"), join(cwd, ".codex", "hooks.json"), "junction");
    expect(refusal()).toBe("the project has Codex settings of its own");
  });

  it("follows a link into a repository whose settings only its real path shows", () => {
    const repository = join(cwd, "..", "..", "repository");
    put(join(repository, ".git", "HEAD"), "ref: refs/heads/main\n");
    put(join(repository, ".codex", "hooks.json"));
    mkdirSync(join(repository, "inner"));
    symlinkSync(join(repository, "inner"), join(cwd, "linked"), "junction");
    expect(refusal({ cwd: join(cwd, "linked") })).toBe("the project has Codex settings of its own");
  });

  it("is refused in a linked worktree, whose hooks come from the main checkout", () => {
    const main = join(cwd, "main");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: main, stdio: "pipe" });
    mkdirSync(main);
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "first");
    git("worktree", "add", "-q", join(cwd, "side"));
    expect(refusal({ cwd: main })).toBeNull();
    expect(refusal({ cwd: join(cwd, "side") })).toContain("linked worktree");
  });

  it("is refused, with nothing of the path in the log, when the folder is gone", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(refusal({ cwd: join(cwd, "gone") })).toBe("the decision failed");
    expect(warn.mock.calls.flat().join(" ")).not.toContain(root);
    warn.mockRestore();
  });

  it("knows where an administrator's files are", () => {
    expect(codexSystemFolder("linux")).toBe("/etc/codex");
    expect(codexSystemFolder("darwin")).toBe("/etc/codex");
    expect(codexSystemFolder("win32", { ProgramData: "D:\\Data" })).toContain("D:\\Data");
  });
});

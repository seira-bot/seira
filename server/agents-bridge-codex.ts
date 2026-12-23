// Whether anything Codex reads for a turn could judge an agents tool by its own name (see agents-bridge-switch.ts).
// Security invariant: a file Codex reads and this does not understand means no bridge.
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { inFlatpak } from "./flatpak-host.ts";
import { settingsFileText } from "./settings-file-text.ts";
import { parseToml } from "./toml-lite.ts";

/** Where an administrator's Codex files are. */
export function codexSystemFolder(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  return platform === "win32" ? join(env.ProgramData || "C:\\ProgramData", "OpenAI", "Codex") : "/etc/codex";
}

const SYSTEM_FILES = ["config.toml", "requirements.toml", "managed_config.toml", "hooks.json"];
/** The config.toml tables and keys that say nothing about a tool: folder trust and notices, which Codex writes itself,
 * its terminal screen and the model. Any other key (hooks, mcp_servers, profiles, features, one nobody has heard of) may. */
const HARMLESS_KEYS: ReadonlySet<string> = new Set(["projects", "notice", "tui", "model", "model_reasoning_effort"]);

/** Whether anything at all is at `path`, a dangling link too. Throws when that cannot be told. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/** The project settings Codex reads for a turn in `cwd`: `.codex` in every folder from there up to the repository's
 * top, or in `cwd` alone outside a repository. A linked worktree or submodule takes its hooks from another checkout. */
function projectRefusal(cwd: string): string | null {
  const settings: boolean[] = [];
  for (let folder = resolve(cwd); ; folder = dirname(folder)) {
    settings.push(["config.toml", "hooks.json"].some((name) => present(join(folder, ".codex", name))));
    const git = join(folder, ".git");
    if (present(git)) {
      if (!statSync(git).isDirectory()) return "the folder is a linked worktree or submodule, whose Codex hooks come from another checkout";
      const head = join(git, "HEAD");
      if (present(head) && !lstatSync(head).isFile()) return "the repository's HEAD is not a plain file";
      if (present(head)) return settings.includes(true) ? "the project has Codex settings of its own" : null;
    }
    if (dirname(folder) === folder) return settings[0] ? "the project has Codex settings of its own" : null;
  }
}

/** Why a Codex turn is not bridged, or null. Codex can judge a tool by name through a hook, `mcp_servers.agents` in any
 * layer of its configuration, or an administrator's requirements. Only an engine with a Codex home of its own (Direct
 * API, Company) qualifies: a ChatGPT sign-in works from the person's own Codex setup. Throws when a folder cannot be read. */
export function codexRefusal(engine: { config?: unknown; environment?: Record<string, string | undefined>; cwd?: string }, env: NodeJS.ProcessEnv, home: string, systemFolder: string): string | null {
  const config = engine.config as { endpoint?: unknown; managed?: unknown } | undefined;
  if (!config?.endpoint && !config?.managed) return "Codex on a ChatGPT sign-in reads the person's own configuration and hooks, which this version does not examine";
  if (inFlatpak(env)) return "Codex runs outside the Flatpak, where its files cannot all be seen";
  // Codex signs in with a token from its environment whatever its credential store, then takes its organisation's policy.
  if (Object.entries({ ...env, ...engine.environment }).some(([name, value]) => value && /^CODEX_\w*TOKEN$/i.test(name))) return "Codex has a sign-in in its environment, whose organisation can set a policy";
  const codexHome = engine.environment?.CODEX_HOME;
  if (!codexHome || !isAbsolute(codexHome)) return "Codex has no home of its own";
  if (SYSTEM_FILES.some((name) => present(join(systemFolder, name)))) return "an administrator set up Codex on this machine";
  if (present(join(codexHome, "hooks.json"))) return "Codex has hooks";
  const text = settingsFileText(join(codexHome, "config.toml"));
  if (text === "unreadable") return "Codex's configuration cannot be read";
  if (text !== null) {
    let keys: string[];
    try {
      keys = Object.keys(parseToml(text));
    } catch {
      return "Codex's configuration cannot be read";
    }
    if (keys.some((key) => !HARMLESS_KEYS.has(key))) return "Codex's configuration sets more than a model and folder trust";
  }
  const cwd = engine.cwd ?? home;
  return projectRefusal(cwd) ?? projectRefusal(realpathSync(cwd));
}

// Which endpoint and account a Claude Code turn uses, in the order Claude Code chooses them (2.1.357).
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ProviderIdentity } from "../contracts.ts";
import { userHome } from "../env-path.ts";
import { settingsFileText } from "../settings-file-text.ts";
import { claudeLoginIdentity } from "./claude-auth-status.ts";
import { claudeManagedPolicyFiles } from "./claude-managed-policy.ts";
import { networkRoute } from "./network-route-env.ts";

export interface ClaudeAuthSettings { env?: Record<string, string>; apiKeyHelper?: string }

export interface ClaudeTurnRoute {
  cli: string;
  /** The environment of the turn. */
  env: NodeJS.ProcessEnv;
  /** The account's own settings that the turn follows. */
  settings: ClaudeAuthSettings;
  /** Claude Code's config folder for this account. */
  configDir: string;
  /** The turn loads settings that `settings` does not name: all of the person's own. */
  loadsUserSettings: boolean;
  cwd?: string;
  managedFiles?: readonly string[];
}

/** What a task's folder may set in `env`. Security invariant: a name that is not here can choose where a turn goes. */
const HARMLESS_FOLDER_ENV = new Set([
  "BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS", "BASH_MAX_OUTPUT_LENGTH", "MAX_THINKING_TOKENS", "MAX_MCP_OUTPUT_TOKENS", "MCP_TIMEOUT", "MCP_TOOL_TIMEOUT",
  "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "DISABLE_AUTOUPDATER", "DISABLE_COST_WARNINGS", "DISABLE_ERROR_REPORTING", "DISABLE_TELEMETRY", "FORCE_COLOR", "NO_COLOR", "NODE_ENV",
]);
/** Settings that run a program for a credential, or choose a login or a way out. */
const CREDENTIAL_SETTING = /helper$|refresh$|export$|credential|login|proxy|gateway|provider|endpoint|baseurl/i;

/** `CLAUDE_CODE_USE_…` that choose a tool or a plugin source, and no provider. */
const NO_PROVIDER_SWITCH = new Set(["CLAUDE_CODE_USE_POWERSHELL_TOOL", "CLAUDE_CODE_USE_COWORK_PLUGINS", "CLAUDE_CODE_USE_NATIVE_FILE_SEARCH"]);
/** Sign-ins whose account can change without a trace in the environment. */
const UNNAMED_SIGN_IN = new Set([
  "ANTHROPIC_PROFILE", "ANTHROPIC_CONFIG_DIR", "ANTHROPIC_ENVIRONMENT_KEY", "ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_IDENTITY_TOKEN", "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "CLAUDE_CODE_CUSTOM_OAUTH_URL", "CLAUDE_CODE_HOST_AUTH_ENV_VAR", "CLAUDE_CODE_HOST_CREDS_FILE", "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
  "CLAUDE_CODE_SESSION_ACCESS_TOKEN", "CLAUDE_SESSION_INGRESS_TOKEN_FILE",
]);
const unnamed = (key: string) => UNNAMED_SIGN_IN.has(key) || key.endsWith("_FILE_DESCRIPTOR") || (key.startsWith("CLAUDE_CODE_USE_") && !NO_PROVIDER_SWITCH.has(key));

/** Claude Code reads the policy's drop-in folder after its main file, by name. */
function withDropIns(file: string): string[] {
  const folder = join(dirname(file), "managed-settings.d");
  return [file, ...(existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith(".json")).sort().map((name) => join(folder, name)) : [])];
}

/** What these settings files set, the last one first in rank. Throws for a file that is there and cannot be read. */
function choices(files: readonly string[]): { env: Record<string, string>; credential: boolean } {
  const env: Record<string, string> = {};
  let credential = false;
  for (const file of files) {
    const text = settingsFileText(file);
    if (text === null) continue;
    if (text === "unreadable") throw new Error("a Claude settings file cannot be read");
    const settings = JSON.parse(text) as Record<string, unknown> | null;
    for (const [key, value] of Object.entries(settings?.env ?? {})) env[key] = String(value);
    credential ||= Object.entries(settings ?? {}).some(([key, value]) => Boolean(value) && CREDENTIAL_SETTING.test(key));
  }
  return { env, credential };
}

/** An on-disk Anthropic profile signs a turn in without a variable that says so. */
const activeProfile = (env: NodeJS.ProcessEnv) => join(env.XDG_CONFIG_HOME || join(userHome(env), ".config"), "anthropic", "active_config");

export async function claudeIdentity({ cli, env, settings, configDir, loadsUserSettings, cwd, managedFiles = claudeManagedPolicyFiles() }: ClaudeTurnRoute): Promise<ProviderIdentity | null> {
  if (loadsUserSettings) return null;
  // The folder's files can come from anyone who can change the project, so what they choose is never the approved account.
  const folder = choices(cwd === undefined ? [] : ["settings.json", "settings.local.json"].map((name) => join(cwd, ".claude", name)));
  if (folder.credential || Object.keys(folder.env).some((key) => !HARMLESS_FOLDER_ENV.has(key))) return null;
  // Claude Code renews this policy by itself when it starts.
  if (settingsFileText(join(configDir, "remote-settings.json")) !== null || existsSync(activeProfile(env))) return null;
  const managed = choices(managedFiles.flatMap(withDropIns));
  if (managed.credential) return null;
  const all: Record<string, string | undefined> = { ...env, ...settings.env, ...managed.env };
  if (Object.entries(all).some(([key, value]) => value && unnamed(key.toUpperCase()))) return null;

  const value = (key: string) => all[key] ?? "";
  const endpoint = JSON.stringify([value("ANTHROPIC_BASE_URL"), networkRoute(all)]);
  const shared = ["ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_ORGANIZATION_ID", "ANTHROPIC_WORKSPACE_ID", "CLAUDE_CODE_ORGANIZATION_UUID"].map(value);
  const keys = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"].map(value);
  if (keys.some(Boolean)) return { endpoint, account: JSON.stringify(["key", ...keys, shared]) };
  if (settings.apiKeyHelper) return null;
  const token = value("CLAUDE_CODE_OAUTH_TOKEN");
  if (token) return { endpoint, account: JSON.stringify(["token", token, shared]) };
  const login = await claudeLoginIdentity(cli, env);
  return login ? { endpoint, account: JSON.stringify(["login", login, shared]) } : null;
}

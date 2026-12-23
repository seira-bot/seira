// Which endpoint and account a Claude Code turn uses, in the order Claude Code chooses them (2.1.330).
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ProviderIdentity } from "../contracts.ts";
import { settingsFileText } from "../settings-file-text.ts";
import { claudeLoginIdentity } from "./claude-auth-status.ts";
import { claudeManagedPolicyFiles } from "./claude-managed-policy.ts";

export interface ClaudeAuthSettings { env?: Record<string, string>; apiKeyHelper?: string }

export interface ClaudeTurnRoute {
  cli: string;
  /** The environment of the turn. */
  env: NodeJS.ProcessEnv;
  /** The account's own settings that the turn follows. */
  settings: ClaudeAuthSettings;
  cwd?: string;
  /** Each variable that chooses an account or an endpoint. */
  accountKeys: readonly string[];
  managedFiles?: readonly string[];
}

/** Claude Code reads the policy's drop-in folder after its main file, by name. */
function withDropIns(file: string): string[] {
  const folder = join(dirname(file), "managed-settings.d");
  return [file, ...(existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith(".json")).sort().map((name) => join(folder, name)) : [])];
}

/** What these settings files choose, the last one first in rank. Throws for a file that is there and cannot be read. */
function choices(files: readonly string[], accountKeys: readonly string[]): ClaudeAuthSettings & { env: Record<string, string> } {
  const env: Record<string, string> = {};
  let apiKeyHelper: string | undefined;
  for (const file of files) {
    const text = settingsFileText(file);
    if (text === null) continue;
    if (text === "unreadable") throw new Error("a Claude settings file cannot be read");
    const settings = JSON.parse(text) as { env?: Record<string, unknown>; apiKeyHelper?: unknown } | null;
    for (const key of accountKeys) if (settings?.env?.[key] !== undefined) env[key] = String(settings.env[key]);
    if (settings?.apiKeyHelper) apiKeyHelper = String(settings.apiKeyHelper);
  }
  return { env, ...(apiKeyHelper ? { apiKeyHelper } : {}) };
}

export async function claudeIdentity({ cli, env, settings, cwd, accountKeys, managedFiles = claudeManagedPolicyFiles() }: ClaudeTurnRoute): Promise<ProviderIdentity | null> {
  // The folder's files can come from anyone who can change the project, so what they choose is never the approved account.
  const folder = cwd === undefined ? { env: {} } : choices(["settings.json", "settings.local.json"].map((name) => join(cwd, ".claude", name)), accountKeys);
  if (folder.apiKeyHelper || Object.keys(folder.env).length) return null;
  const managed = choices(managedFiles.flatMap(withDropIns), accountKeys);
  const value = (key: string) => managed.env[key] ?? settings.env?.[key] ?? env[key] ?? "";
  // A cloud's own sign-in, a descriptor and a helper's answer can change without a trace here.
  if (accountKeys.some((key) => (key.startsWith("CLAUDE_CODE_USE_") || key.endsWith("_FILE_DESCRIPTOR")) && value(key))) return null;
  const endpoint = JSON.stringify([value("ANTHROPIC_BASE_URL")]);
  const headers = value("ANTHROPIC_CUSTOM_HEADERS");
  const keys = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"].map(value);
  if (keys.some(Boolean)) return { endpoint, account: JSON.stringify(["key", ...keys, headers]) };
  if (managed.apiKeyHelper || settings.apiKeyHelper) return null;
  const token = value("CLAUDE_CODE_OAUTH_TOKEN");
  if (token) return { endpoint, account: JSON.stringify(["token", token, headers]) };
  const login = await claudeLoginIdentity(cli, env);
  return login ? { endpoint, account: JSON.stringify(["login", login, headers]) } : null;
}

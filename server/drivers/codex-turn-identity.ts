// Which endpoint and account a turn on the person's own Codex setup uses: the provider that the model names, in config.toml
// and its profiles, and the login that Codex reports (codex-cli 0.167).
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";

import { canonicalJson } from "../../shared/package-format.ts";
import type { ProviderIdentity } from "../contracts.ts";
import { settingsFileText } from "../settings-file-text.ts";
import { decodeCodexSelection, OFFICIAL_CODEX_PROVIDER } from "./codex-catalog.ts";
import { codexAccountRead, codexHome } from "./codex-identity.ts";
import { storedCodexLogin } from "./codex-login.ts";
import { keyringLogin } from "./codex-shared-home.ts";
import { decodeInjectId, hostApiKey, localHost } from "./local-inject.ts";
import { networkRoute } from "./network-route-env.ts";

type Env = Record<string, string | undefined>;
type Table = Record<string, unknown>;

const SYSTEM_CONFIGS = process.platform === "win32" ? [join(process.env.ProgramData || "C:\\ProgramData", "OpenAI", "Codex", "config.toml")] : ["/etc/codex/config.toml", "/etc/codex/managed_config.toml"];
/** Providers that Codex defines itself and that take no login. */
const LOCAL_PROVIDERS = new Set(["oss", "ollama", "lmstudio"]);
const ADDRESSES = ["openai_base_url", "chatgpt_base_url"] as const;
const LOCAL_ADDRESS_ENV = ["CODEX_OSS_BASE_URL", "CODEX_OSS_PORT"] as const;
/** What a project's own config may set. Security invariant: a name that is not here can choose where a turn goes. */
const HARMLESS_PROJECT_KEYS = new Set(["approval_policy", "hide_agent_reasoning", "mcp_servers", "model", "model_reasoning_effort", "model_reasoning_summary", "model_verbosity",
  "personality", "project_doc_fallback_filenames", "project_doc_max_bytes", "sandbox_mode", "sandbox_workspace_write", "tool_output_token_limit", "web_search"]);
const ACCOUNT_READ_TIMEOUT_MS = 8_000;

const isTable = (value: unknown): value is Table => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (table: unknown, key: string): unknown => isTable(table) && Object.hasOwn(table, key) ? table[key] : undefined;
const pick = (table: unknown, keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, own(table, key)]));

/** Throws for a file that is there and cannot be read. */
function tomlFile(path: string): Table | null {
  const text = settingsFileText(path);
  if (text === "unreadable") throw new Error("a Codex config file cannot be read");
  return text === null ? null : parse(text);
}

/** The login of this home, by a name that does not change when its tokens are renewed. */
async function loginOf(cli: string, env: Env, home: string): Promise<unknown[] | null> {
  // The keyring says neither which workspace a login is for nor which key it is.
  if (keyringLogin(home)) return null;
  const account = await codexAccountRead(cli, env, { refreshToken: false }, ACCOUNT_READ_TIMEOUT_MS);
  const stored: unknown = JSON.parse(storedCodexLogin(env) ?? "null");
  if (account?.type === "chatgpt") {
    const workspace = own(own(stored, "tokens"), "account_id");
    return typeof account.email === "string" && account.email && typeof workspace === "string" && workspace ? ["chatgpt", account.email.toLowerCase(), workspace] : null;
  }
  const key = account?.type === "apiKey" ? own(stored, "OPENAI_API_KEY") : undefined;
  return typeof key === "string" && key ? ["key", key] : null;
}

export async function codexTurnIdentity({ cli, env, model, cwd, systemConfigs = SYSTEM_CONFIGS }: { cli: string; env: Env; model: string; cwd?: string; systemConfigs?: readonly string[] }): Promise<ProviderIdentity | null> {
  const home = codexHome(env), { modelProvider: provider } = decodeCodexSelection(model);
  if (!home || !provider) return null;
  const project = cwd === undefined ? null : tomlFile(join(cwd, ".codex", "config.toml"));
  if (project && Object.keys(project).some((key) => !HARMLESS_PROJECT_KEYS.has(key))) return null;

  const profiles = existsSync(home) ? readdirSync(home).filter((file) => file.endsWith(".config.toml")).sort() : [];
  const configs = [...systemConfigs, ...["config.toml", ...profiles].map((file) => join(home, file))].map(tomlFile);
  const tables = configs.map((config) => own(own(config, "model_providers"), provider)).filter(isTable);
  const host = localHost(decodeInjectId(model)?.host ?? "");
  const endpoint = canonicalJson([provider, host?.baseUrl, tables.map((table) => pick(table, ["base_url", "query_params", "wire_api"])),
    configs.map((config) => [pick(config, ADDRESSES), Object.values(own(config, "profiles") ?? {}).map((profile) => pick(profile, ADDRESSES))]),
    env.OPENAI_BASE_URL, pick(env, LOCAL_ADDRESS_ENV), networkRoute(env)]);

  // Codex loads this file into its environment when it starts.
  const ownEnv = settingsFileText(join(home, ".env"));
  if (ownEnv === "unreadable") return null;
  const named = tables.flatMap((table) => [table.env_key, ...Object.values(isTable(table.env_http_headers) ? table.env_http_headers : {})]);
  const keys = [tables, named.map((name) => typeof name === "string" ? env[name] : undefined), env.CODEX_API_KEY, env.CODEX_ACCESS_TOKEN, ownEnv];
  // A command that prints a token can print another one at any time.
  if (tables.some((table) => Object.hasOwn(table, "auth"))) return null;
  if (host) return { endpoint, account: canonicalJson(["local", hostApiKey(host, env), keys]) };
  if (LOCAL_PROVIDERS.has(provider)) return { endpoint, account: canonicalJson(["local", keys]) };
  const official = provider === OFFICIAL_CODEX_PROVIDER;
  if (!official && !tables.length) return null;
  if (!official && !tables.some((table) => table.requires_openai_auth === true)) return { endpoint, account: canonicalJson(["provider", keys]) };
  const login = await loginOf(cli, env, home);
  return login && { endpoint, account: canonicalJson(["login", login, keys]) };
}

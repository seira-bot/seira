import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { codexTurnIdentity } from "./codex-turn-identity.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-codex-app-server.ts");
let root: string, home: string;
const config = (text: string, name = "config.toml") => writeFileSync(join(home, name), text);
const login = (value: unknown) => writeFileSync(join(home, "auth.json"), JSON.stringify(value));
const tokens = (account: string, access = "a1") => ({ tokens: { account_id: account, access_token: access, refresh_token: `r-${access}` } });
const ask = (model: string, env: Record<string, string> = {}, cwd?: string, systemConfigs: string[] = []) =>
  codexTurnIdentity({ cli: FAKE_CLI, env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, CODEX_HOME: home, ...env }, model, systemConfigs, ...(cwd ? { cwd } : {}) });
/** Which part of the identity differs. */
const differs = (one: Awaited<ReturnType<typeof ask>>, two: Awaited<ReturnType<typeof ask>>) => [one!.endpoint !== two!.endpoint, one!.account !== two!.account];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "seira-codex-turn-"));
  home = join(root, ".codex");
  mkdirSync(home);
  chmodSync(FAKE_CLI, 0o755);
});
afterEach(() => removeTempDir(root));

describe("a ChatGPT sign-in", () => {
  it("stays the same when its tokens are renewed, and is another one for another person or workspace", async () => {
    login(tokens("w1"));
    const first = await ask("gpt-5.5");
    expect(JSON.stringify(first)).not.toContain("r-a1");
    login(tokens("w1", "a2"));
    expect(await ask("gpt-5.5")).toEqual(first);
    login(tokens("w2"));
    expect(differs(first, await ask("gpt-5.5"))).toEqual([false, true]);
    login(tokens("w1"));
    expect(differs(first, await ask("gpt-5.5", { FAKE_CODEX_ACCOUNT_EMAIL: "bo@example.test" }))).toEqual([false, true]);
  });

  it("is nothing when Codex does not answer, is signed out, keeps no workspace, or keeps its login in the keyring", async () => {
    expect(await ask("gpt-5.5")).toBeNull();
    login(tokens("w1"));
    for (const mode of ["none", "error"]) expect(await ask("gpt-5.5", { FAKE_CODEX_ACCOUNT_MODE: mode })).toBeNull();
    config('cli_auth_credentials_store = "keyring"\n');
    expect(await ask("gpt-5.5")).toBeNull();
  });
});

it("follows the key of an API key login, and an address in config.toml or a profile", async () => {
  const env = { FAKE_CODEX_ACCOUNT: "apikey" };
  login({ OPENAI_API_KEY: "k1" });
  const first = await ask("gpt-5.5", env);
  login({ OPENAI_API_KEY: "k2" });
  expect(differs(first, await ask("gpt-5.5", env))).toEqual([false, true]);
  login({ OPENAI_API_KEY: "k1" });
  config('openai_base_url = "https://other.test/v1"\n', "work.config.toml");
  expect(differs(first, await ask("gpt-5.5", env))).toEqual([true, false]);
});

it("follows an address and a proxy from the environment, and an address of a profile inside config.toml", async () => {
  const env = { FAKE_CODEX_ACCOUNT: "apikey" };
  login({ OPENAI_API_KEY: "k1" });
  const first = await ask("gpt-5.5", env);
  for (const key of ["OPENAI_BASE_URL", "HTTPS_PROXY", "SSL_CERT_FILE"]) expect(differs(first, await ask("gpt-5.5", { ...env, [key]: "https://other.test" })), key).toEqual([true, false]);
  config('[profiles.work]\nchatgpt_base_url = "https://other.test"\n');
  expect(differs(first, await ask("gpt-5.5", env))).toEqual([true, false]);
});

it("follows the address variable and the key of a local host", async () => {
  const first = await ask("unsloth::m", { UNSLOTH_STUDIO_AUTH_TOKEN: "k1" });
  expect(differs(first, await ask("unsloth::m", { UNSLOTH_STUDIO_AUTH_TOKEN: "k2" }))).toEqual([false, true]);
  expect((await ask("ollama::m", { CODEX_OSS_BASE_URL: "http://127.0.0.1:1" }))!.endpoint).not.toBe((await ask("ollama::m"))!.endpoint);
});

describe("a provider of config.toml", () => {
  const table = (url: string, more = "") => config(`[model_providers.acme]\nname = "Acme"\nbase_url = "${url}"\nenv_key = "ACME_KEY"\n${more}`);

  it("is the address and the key that its table names", async () => {
    table("https://one.test/v1");
    const first = await ask("acme::m", { ACME_KEY: "k1" });
    expect(await ask("acme::m", { ACME_KEY: "k1", OTHER: "x" })).toEqual(first);
    expect(differs(first, await ask("acme::m", { ACME_KEY: "k2" }))).toEqual([false, true]);
    table("https://two.test/v1");
    expect((await ask("acme::m", { ACME_KEY: "k1" }))!.endpoint).not.toBe(first!.endpoint);
  });

  it("is nothing without a table, with a command that prints its token, or with a file that cannot be read", async () => {
    expect(await ask("acme::m")).toBeNull();
    table("https://one.test/v1", '[model_providers.acme.auth]\ncommand = "print-token"\n');
    expect(await ask("acme::m", { ACME_KEY: "k1" })).toBeNull();
    config("= broken");
    await expect(ask("acme::m", { ACME_KEY: "k1" })).rejects.toThrow();
  });

  it.each([
    ["base_url", 'base_url = "https://two.test/v1"\n'], ["query_params", 'query_params = { api-version = "2" }\n'], ["wire_api", 'wire_api = "chat"\n'],
  ])("follows its %s as part of the endpoint", async (key, line) => {
    const body = (more: string) => config(`[model_providers.acme]\nname = "Acme"\nenv_key = "ACME_KEY"\n${key === "base_url" ? "" : 'base_url = "https://one.test/v1"\n'}${more}`);
    body(key === "base_url" ? 'base_url = "https://one.test/v1"\n' : "");
    const first = await ask("acme::m", { ACME_KEY: "k1" });
    body(line);
    expect((await ask("acme::m", { ACME_KEY: "k1" }))!.endpoint).not.toBe(first!.endpoint);
  });

  it("follows each variable that a header of it names, a token written into it, and Codex's own keys", async () => {
    table("https://one.test/v1", 'env_http_headers = { X-Team = "TEAM_TOKEN" }\n');
    const env = { ACME_KEY: "k1", TEAM_TOKEN: "t1", CODEX_API_KEY: "c1", CODEX_ACCESS_TOKEN: "a1" }, first = await ask("acme::m", env);
    for (const key of Object.keys(env)) expect(differs(first, await ask("acme::m", { ...env, [key]: "other" })), key).toEqual([false, true]);
    writeFileSync(join(home, ".env"), "ACME_KEY=k3\n");
    expect(differs(first, await ask("acme::m", env))).toEqual([false, true]);
    rmSync(join(home, ".env"));
    table("https://one.test/v1", 'env_http_headers = { X-Team = "TEAM_TOKEN" }\nexperimental_bearer_token = "b"\n');
    expect(differs(first, await ask("acme::m", env))).toEqual([false, true]);
  });

  it("names the login too when it needs one", async () => {
    table("https://one.test/v1", "requires_openai_auth = true\n");
    const env = { ACME_KEY: "k1", FAKE_CODEX_ACCOUNT: "apikey" };
    expect(await ask("acme::m", env)).toBeNull();
    login({ OPENAI_API_KEY: "one" });
    const first = await ask("acme::m", env);
    login({ OPENAI_API_KEY: "two" });
    expect(differs(first, await ask("acme::m", env))).toEqual([false, true]);
    login({ OPENAI_API_KEY: "one" });
    expect(differs(first, await ask("acme::m", { ...env, ACME_KEY: "k2" }))).toEqual([false, true]);
  });

  it("is read from the system's config as well, and is refused when a config is there and cannot be read", async () => {
    const system = join(root, "system.toml");
    writeFileSync(system, '[model_providers.acme]\nbase_url = "https://one.test/v1"\n');
    const first = await ask("acme::m", {}, undefined, [system]);
    writeFileSync(system, '[model_providers.acme]\nbase_url = "https://two.test/v1"\n');
    expect(differs(first, await ask("acme::m", {}, undefined, [system]))[0]).toBe(true);
    rmSync(system);
    mkdirSync(system);
    table("https://one.test/v1");
    await expect(ask("acme::m", {}, undefined, [system])).rejects.toThrow("cannot be read");
    mkdirSync(join(home, ".env"));
    expect(await ask("acme::m")).toBeNull();
  });

  it("is refused when the task's folder chooses a provider", async () => {
    table("https://one.test/v1");
    const cwd = join(root, "project"), env = { ACME_KEY: "k1" };
    mkdirSync(join(cwd, ".codex"), { recursive: true });
    writeFileSync(join(cwd, ".codex", "config.toml"), 'model_reasoning_effort = "high"\n');
    expect(await ask("acme::m", env, cwd)).toEqual(await ask("acme::m", env));
    for (const text of ['[model_providers.acme]\nbase_url = "https://other.test"\n', 'openai_base_url = "https://other.test"\n', 'profile = "x"\n', "some_new_name = 1\n"]) {
      writeFileSync(join(cwd, ".codex", "config.toml"), text);
      expect(await ask("acme::m", env, cwd), text).toBeNull();
    }
  });
});

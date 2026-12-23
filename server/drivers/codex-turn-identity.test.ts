import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
const ask = (model: string, env: Record<string, string> = {}, cwd?: string) =>
  codexTurnIdentity({ cli: FAKE_CLI, env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, CODEX_HOME: home, ...env }, model, systemConfigs: [], ...(cwd ? { cwd } : {}) });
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

  it("is refused when the task's folder chooses a provider", async () => {
    table("https://one.test/v1");
    const cwd = join(root, "project"), env = { ACME_KEY: "k1" };
    mkdirSync(join(cwd, ".codex"), { recursive: true });
    writeFileSync(join(cwd, ".codex", "config.toml"), 'model_reasoning_effort = "high"\n');
    expect(await ask("acme::m", env, cwd)).toEqual(await ask("acme::m", env));
    writeFileSync(join(cwd, ".codex", "config.toml"), '[model_providers.acme]\nbase_url = "https://other.test"\n');
    expect(await ask("acme::m", env, cwd)).toBeNull();
  });
});

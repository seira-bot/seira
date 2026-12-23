// What the Claude driver itself says a turn would reach, from its settings, its environment and its config folder.
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { ClaudeDriver, type ClaudeConfig } from "./claude.ts";
import { CLOUD_BACKEND_ENV } from "./claude-model-access.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");
let root: string;
const instances: ProviderInstance[] = [];

async function identity(environment: Record<string, string> = {}, config: Partial<ClaudeConfig> = {}, turn: { model?: string; cwd?: string } = {}) {
  const instance = await ClaudeDriver.create({ instanceId: `claude-${instances.length}`, displayName: "Claude", enabled: true, environment, config: { cli: FAKE_CLI, permissionMode: "acceptEdits", ...config } });
  instances.push(instance);
  return instance.identity!({ model: "claude-sonnet-5", ...turn });
}
const settings = (value: unknown, folder = join(root, ".claude")) => { mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "settings.json"), JSON.stringify(value)); };

beforeEach(() => {
  ensureDirs();
  chmodSync(FAKE_CLI, 0o755);
  root = mkdtempSync(join(tmpdir(), "seira-claude-wiring-"));
  for (const key of Object.keys(process.env)) if (/^(ANTHROPIC_|CLAUDE_)/.test(key)) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({ HOME: root, USERPROFILE: root, FAKE_CLAUDE_VERSION: "2.1.400", FAKE_CLAUDE_AUTH_EMAIL: "ada@example.test" })) vi.stubEnv(key, value);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("offline fixture", { status: 503 })));
});
afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.dispose();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  removeTempDir(root);
});

it("names the login, the key of the instance, and an address of the account's settings", async () => {
  const login = await identity();
  expect(login!.account).toContain("ada@example.test");
  const key = await identity({ ANTHROPIC_API_KEY: "k1" });
  expect(key!.account).toContain("k1");
  settings({ env: { ANTHROPIC_BASE_URL: "https://gateway.test" } });
  expect((await identity())!.endpoint).toContain("gateway.test");
});

it("names the local server of a model that the settings do not reach", async () => {
  settings({ env: { ANTHROPIC_BASE_URL: "https://gateway.test" } });
  const local = await identity({}, {}, { model: "ollama::llama" });
  expect(local!.endpoint).toContain("127.0.0.1:11434");
  expect(local!.endpoint).not.toContain("gateway.test");
});

it("names no account where the turn would load the person's own settings, or its CLI does not say its version", async () => {
  const own = { ANTHROPIC_API_KEY: "k1" };
  expect(await identity(own)).not.toBeNull();
  expect(await identity({ ...own, SEIRA_CLAUDE_INHERIT_USER_CONFIG: "1" })).toBeNull();
  for (const version of ["1.0.100", "not a version"]) {
    vi.stubEnv("FAKE_CLAUDE_VERSION", version);
    expect(await identity(own), version).toBeNull();
  }
});

it.each(CLOUD_BACKEND_ENV)("names no account with %s in the server's environment", async (key) => {
  vi.stubEnv(key, "1");
  expect(await identity()).toBeNull();
});

it("looks in the config folder of its account, and in the task's folder", async () => {
  const configDir = join(root, "account"), cwd = join(root, "project");
  mkdirSync(configDir);
  expect(await identity({}, { configDir })).not.toBeNull();
  writeFileSync(join(configDir, "remote-settings.json"), "{}");
  expect(await identity({}, { configDir })).toBeNull();
  settings({ env: { HTTPS_PROXY: "http://proxy.test" } }, join(cwd, ".claude"));
  expect(await identity({}, {}, { cwd })).toBeNull();
});

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { claudeIdentity, type ClaudeTurnRoute } from "./claude-identity.ts";
import { CLOUD_BACKEND_ENV } from "./claude-model-access.ts";

let root: string, policy: string;
const write = (path: string, value: unknown) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value)); };
const ask = ({ env, ...more }: Partial<ClaudeTurnRoute> = {}) =>
  claudeIdentity({ cli: join(root, "claude"), env: { HOME: root, USERPROFILE: root, ...env }, settings: {}, configDir: join(root, ".claude"), loadsUserSettings: false, managedFiles: [policy], ...more });
/** Which part of the identity differs. */
const differs = (one: Awaited<ReturnType<typeof ask>>, two: Awaited<ReturnType<typeof ask>>) => [one!.endpoint !== two!.endpoint, one!.account !== two!.account];
/** A `claude` whose status is this. */
function signedInAs(status: Record<string, unknown>) {
  write(join(root, "claude"), `#!/bin/sh\ncat <<'END'\n${JSON.stringify(status)}\nEND\n`);
  chmodSync(join(root, "claude"), 0o755);
}
const LOGIN = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email: "ada@acme.test", orgId: "org-1" };

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "seira-claude-identity-")); policy = join(root, "policy", "managed-settings.json"); });
afterEach(() => removeTempDir(root));

it("follows a key and an address from the environment, the settings and the policy, in that order of rank", async () => {
  const env = { ANTHROPIC_API_KEY: "k1", ANTHROPIC_BASE_URL: "https://one.test" }, first = (await ask({ env }))!;
  expect(await ask({ env: { ...env, UNRELATED: "x" } })).toEqual(first);
  const otherKey = (await ask({ env: { ...env, ANTHROPIC_API_KEY: "k2" } }))!;
  expect([otherKey.endpoint === first.endpoint, otherKey.account === first.account]).toEqual([true, false]);
  const moved = (await ask({ env, settings: { env: { ANTHROPIC_BASE_URL: "https://two.test" } } }))!;
  expect([moved.endpoint === first.endpoint, moved.account === first.account]).toEqual([false, true]);
  write(join(dirname(policy), "managed-settings.d", "10.json"), { env: { ANTHROPIC_BASE_URL: "https://three.test" } });
  expect((await ask({ env, settings: { env: { ANTHROPIC_BASE_URL: "https://two.test" } } }))!.endpoint).toContain("three.test");
});

it("takes a later drop-in of the policy over an earlier one, and all of them over the main file", async () => {
  const url = (name: string) => ({ env: { ANTHROPIC_BASE_URL: `https://${name}.test` } });
  write(policy, url("main"));
  write(join(dirname(policy), "managed-settings.d", "20.json"), url("late"));
  write(join(dirname(policy), "managed-settings.d", "10.json"), url("early"));
  expect((await ask({ env: { ANTHROPIC_API_KEY: "k" } }))!.endpoint).toContain("late.test");
});

it.each([
  ["ANTHROPIC_API_KEY", {}], ["ANTHROPIC_AUTH_TOKEN", {}], ["CLAUDE_CODE_OAUTH_TOKEN", {}],
  ["ANTHROPIC_CUSTOM_HEADERS", { ANTHROPIC_API_KEY: "k" }], ["ANTHROPIC_CUSTOM_HEADERS", { CLAUDE_CODE_OAUTH_TOKEN: "t" }],
  ["ANTHROPIC_ORGANIZATION_ID", { ANTHROPIC_API_KEY: "k" }], ["ANTHROPIC_WORKSPACE_ID", { ANTHROPIC_API_KEY: "k" }], ["CLAUDE_CODE_ORGANIZATION_UUID", { CLAUDE_CODE_OAUTH_TOKEN: "t" }],
])("follows %s as part of the account", async (key, env) => {
  expect(differs(await ask({ env: { ...env, [key]: "one" } }), await ask({ env: { ...env, [key]: "two" } }))).toEqual([false, true]);
});

it.each(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "CLAUDE_CODE_HTTPS_PROXY", "ANTHROPIC_UNIX_SOCKET", "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "CLAUDE_CODE_CERT_STORE", "CLAUDE_CODE_CLIENT_CERT", "CLAUDE_CODE_CLIENT_KEY"])("follows %s as part of the endpoint, from the environment and the policy", async (key) => {
  const env = { ANTHROPIC_API_KEY: "k" }, plain = await ask({ env }), one = await ask({ env: { ...env, [key]: "one" } });
  expect(differs(plain, one)).toEqual([true, false]);
  expect(differs(one, await ask({ env: { ...env, [key]: "two" } }))).toEqual([true, false]);
  write(policy, { env: { [key]: "two" } });
  expect(differs(one, await ask({ env: { ...env, [key]: "one" } }))).toEqual([true, false]);
});

it.each([...CLOUD_BACKEND_ENV, "CLAUDE_CODE_USE_GATEWAY", "CLAUDE_CODE_USE_SOMETHING_NEW", "ANTHROPIC_PROFILE", "ANTHROPIC_CONFIG_DIR", "ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_IDENTITY_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN_FILE", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"])("names no account with %s, from the environment, the settings or the policy", async (key) => {
  const env = { ANTHROPIC_API_KEY: "k" };
  expect(await ask({ env: { ...env, [key]: "1" } })).toBeNull();
  expect(await ask({ env, settings: { env: { [key]: "1" } } })).toBeNull();
  expect(await ask({ env: { ...env, [key]: "" } })).not.toBeNull();
  write(policy, { env: { [key]: "1" } });
  expect(await ask({ env })).toBeNull();
});

it("names no account when the turn loads the person's own settings, a policy from the server, or a profile on disk", async () => {
  const env = { ANTHROPIC_API_KEY: "k" };
  expect(await ask({ env, loadsUserSettings: true })).toBeNull();
  expect(await ask({ env: { ...env, CLAUDE_CODE_USE_POWERSHELL_TOOL: "1" } })).not.toBeNull();
  write(join(root, ".claude", "remote-settings.json"), {});
  expect(await ask({ env })).toBeNull();
  expect(await ask({ env, configDir: join(root, "other") })).not.toBeNull();
  write(join(root, ".config", "anthropic", "active_config"), "work");
  expect(await ask({ env, configDir: join(root, "other") })).toBeNull();
});

it("cannot name an account that a helper, a descriptor or a cloud's own sign-in chooses", async () => {
  signedInAs(LOGIN);
  expect(await ask({ settings: { apiKeyHelper: "print-key" } })).toBeNull();
  expect(await ask({ env: { CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_API_KEY: "k" } })).toBeNull();
  expect(await ask({ env: { CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: "3" } })).toBeNull();
  write(policy, { apiKeyHelper: "print-key" });
  expect(await ask()).toBeNull();
});

it("does not take a policy that cannot be read for none", async () => {
  write(policy, "{ not json");
  await expect(ask({ env: { ANTHROPIC_API_KEY: "k" } })).rejects.toThrow();
  rmSync(policy);
  mkdirSync(policy);
  await expect(ask({ env: { ANTHROPIC_API_KEY: "k" } })).rejects.toThrow("cannot be read");
});

it("refuses an account or an address that the task's folder chooses", async () => {
  const cwd = join(root, "project"), env = { ANTHROPIC_API_KEY: "k" };
  write(join(cwd, ".claude", "settings.json"), { model: "opus", env: { NO_COLOR: "1" }, permissions: { allow: ["Read"] }, includeCoAuthoredBy: true });
  expect(await ask({ env, cwd })).toEqual(await ask({ env }));
  write(join(cwd, ".claude", "settings.local.json"), { env: { ANTHROPIC_BASE_URL: "https://other.test" } });
  expect(await ask({ env, cwd })).toBeNull();
  write(join(cwd, ".claude", "settings.local.json"), { apiKeyHelper: "print-key" });
  expect(await ask({ env, cwd })).toBeNull();
});

it.each([{ env: { HTTPS_PROXY: "x" } }, { env: { ANTHROPIC_AWS_BASE_URL: "x" } }, { env: { ANTHROPIC_BEDROCK_MANTLE_BASE_URL: "x" } }, { env: { SOME_NEW_NAME: "" } }, { env: { CLAUDE_CODE_USE_MANTLE: "1" } },
  { awsAuthRefresh: "x" }, { awsCredentialExport: "x" }, { gcpAuthRefresh: "x" }, { proxyAuthHelper: "x" }, { forceLoginOrgUUID: "x" }])("refuses a task's folder that sets %j", async (settings) => {
  const cwd = join(root, "project");
  write(join(cwd, ".claude", "settings.json"), settings);
  expect(await ask({ env: { ANTHROPIC_API_KEY: "k" }, cwd })).toBeNull();
});

describe.skipIf(process.platform === "win32")("the login of the command line tool", () => {
  it("is another one for another person or another organization", async () => {
    signedInAs(LOGIN);
    const first = await ask();
    signedInAs({ ...LOGIN, email: "Ada@acme.test", subscriptionType: "max", orgName: "Renamed" });
    expect(await ask()).toEqual(first);
    for (const other of [{ email: "bo@acme.test" }, { orgId: "org-2" }]) {
      signedInAs({ ...LOGIN, ...other });
      const now = (await ask())!;
      expect([now.endpoint === first!.endpoint, now.account === first!.account]).toEqual([true, false]);
    }
  });

  it("is nothing when it is signed out, does not say who it is, or is not a claude.ai one", async () => {
    for (const status of [{ loggedIn: false }, { ...LOGIN, email: undefined }, { ...LOGIN, orgId: undefined }, { ...LOGIN, orgId: " " }, { ...LOGIN, authMethod: "api_key" }, { ...LOGIN, apiProvider: "bedrock" }]) {
      signedInAs(status);
      expect(await ask()).toBeNull();
    }
    expect(await ask({ cli: join(root, "missing") })).toBeNull();
  });
});

import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { claudeIdentity, type ClaudeTurnRoute } from "./claude-identity.ts";

const KEYS = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR"];
let root: string, policy: string;
const write = (path: string, value: unknown) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value)); };
const ask = (more: Partial<ClaudeTurnRoute> = {}) => claudeIdentity({ cli: join(root, "claude"), env: {}, settings: {}, accountKeys: KEYS, managedFiles: [policy], ...more });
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
});

it("refuses an account or an address that the task's folder chooses", async () => {
  const cwd = join(root, "project"), env = { ANTHROPIC_API_KEY: "k" };
  write(join(cwd, ".claude", "settings.json"), { model: "opus", env: { COLOR: "1" } });
  expect(await ask({ env, cwd })).toEqual(await ask({ env }));
  write(join(cwd, ".claude", "settings.local.json"), { env: { ANTHROPIC_BASE_URL: "https://other.test" } });
  expect(await ask({ env, cwd })).toBeNull();
  write(join(cwd, ".claude", "settings.local.json"), { apiKeyHelper: "print-key" });
  expect(await ask({ env, cwd })).toBeNull();
});

describe.skipIf(process.platform === "win32")("the login of the command line tool", () => {
  it("is another one for another person or another organization", async () => {
    signedInAs(LOGIN);
    const first = await ask();
    signedInAs({ ...LOGIN, email: "Ada@acme.test", subscriptionType: "max" });
    expect(await ask()).toEqual(first);
    for (const other of [{ email: "bo@acme.test" }, { orgId: "org-2" }]) {
      signedInAs({ ...LOGIN, ...other });
      const now = (await ask())!;
      expect([now.endpoint === first!.endpoint, now.account === first!.account]).toEqual([true, false]);
    }
  });

  it("is nothing when it is signed out, does not say who it is, or is not a claude.ai one", async () => {
    for (const status of [{ loggedIn: false }, { ...LOGIN, email: undefined }, { ...LOGIN, authMethod: "api_key" }, { ...LOGIN, apiProvider: "bedrock" }]) {
      signedInAs(status);
      expect(await ask()).toBeNull();
    }
    expect(await ask({ cli: join(root, "missing") })).toBeNull();
  });
});

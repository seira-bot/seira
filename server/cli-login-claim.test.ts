import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { parseArgs, runLogin, type CliOptions } from "./cli.ts";
import { readClaimLine } from "./cli-login-events.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { startControlPlaneStub, type ControlPlaneStub } from "./testing/control-plane-stub.ts";

const stubs: ControlPlaneStub[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const stub of stubs.splice(0)) await stub.close().catch(() => undefined);
});

async function start() {
  const stub = await startControlPlaneStub({ accounts: "seira-cloud" });
  stubs.push(stub);
  vi.stubEnv("SEIRA_CONTROL_PLANE_URL", stub.url);
  vi.stubEnv("SEIRA_CLOUD_ORIGIN", stub.url);
  return stub;
}

const base = (dataDir: string): CliOptions => ({ command: "login", port: 1, dataDir, tailscale: false, tunnel: false, client: false, pair: true, json: false });

/** Runs `login --claim` with the given standard input lines. */
async function claim(stub: ControlPlaneStub, lines: string[], signedInAs?: string) {
  const dataDir = mkdtempSync(join(tmpdir(), "seira-login-claim-"));
  if (signedInAs) {
    const queue = [`code ${stub.otp}`];
    const quiet = { log: () => undefined, error: () => undefined, ask: async () => "" };
    expect(await runLogin({ ...base(dataDir), email: signedInAs, events: true }, quiet, { ask: () => undefined, readLine: async () => queue.shift() ?? null })).toBe(0);
  }
  const queue = [...lines];
  const keys: string[] = [];
  const text: string[] = [];
  const io = { log: (line: string) => text.push(line), error: (line: string) => text.push(line), ask: async () => "" };
  const events = { ask: () => undefined, readLine: async () => queue.shift() ?? null, claimKey: (key: string) => keys.push(key) };
  try {
    const code = await runLogin({ ...base(dataDir), events: true, claim: true }, io, events);
    let saved = "";
    try { saved = readFileSync(join(dataDir, "tunnel-account.json"), "utf8"); } catch { /* not signed in */ }
    return { code, keys, text: text.join("\n"), saved, stub };
  } finally {
    await removeTempDir(dataDir);
  }
}

describe("seira login --claim", () => {
  it("redeems the token from standard input, stores the same fields as an emailed code, and prints the event key", async () => {
    const stub = await start();
    const result = await claim(stub, [`claim ${stub.claim.token}`]);
    expect(result.code, result.text).toBe(0);
    expect(result.keys).toEqual([stub.claim.eventKey]);
    expect(result.text).toContain(`Signed in as ${stub.claim.email}.`);
    const saved = JSON.parse(result.saved) as Record<string, unknown>;
    expect(saved.companionAccountEmail).toBe(stub.claim.email);

    const dataDir = mkdtempSync(join(tmpdir(), "seira-login-code-"));
    try {
      const queue = [`code ${stub.otp}`];
      const io = { log: () => undefined, error: () => undefined, ask: async () => "" };
      expect(await runLogin({ ...base(dataDir), email: stub.claim.email, events: true }, io, { ask: () => undefined, readLine: async () => queue.shift() ?? null })).toBe(0);
      const viaCode = JSON.parse(readFileSync(join(dataDir, "tunnel-account.json"), "utf8")) as Record<string, unknown>;
      expect(Object.keys(saved).sort()).toEqual(Object.keys(viaCode).sort());
    } finally {
      await removeTempDir(dataDir);
    }
    expect(stub.cloudBodies.find((entry) => entry.path === "/api/cloud/install-claims/redeem")?.body).toMatchObject({ token: stub.claim.token, platform: process.platform });
  });

  it("never prints or stores the token or the event key in a log line or in the saved sign-in", async () => {
    const stub = await start();
    const result = await claim(stub, [`claim ${stub.claim.token}`]);
    for (const secret of [stub.claim.token, stub.claim.eventKey]) {
      expect(result.text).not.toContain(secret);
      expect(result.saved).not.toContain(secret);
    }
  });

  it("answers a token that was already used with one plain sentence and exit 1", async () => {
    const stub = await start();
    expect((await claim(stub, [`claim ${stub.claim.token}`])).code).toBe(0);
    const again = await claim(stub, [`claim ${stub.claim.token}`]);
    expect(again.code).toBe(1);
    expect(again.keys).toEqual([]);
    expect(again.text).toBe("This install command was already used or has expired. Make a new one in the Seira app.");
  });

  it.each<[string, { status: number; error: string; retryAfterSeconds?: number }, RegExp]>([
    ["410", { status: 410, error: "expired" }, /already used or has expired/],
    ["403 device_limit", { status: 403, error: "device_limit" }, /device limit/],
    ["429", { status: 429, error: "rate_limited", retryAfterSeconds: 60 }, /Too many attempts/],
    ["500", { status: 500, error: "internal_error" }, /could not accept this install command/],
  ])("exits 1 with one plain sentence when the Cloud answers %s", async (_name, answer, sentence) => {
    const stub = await start();
    stub.redeemAnswers.push(answer);
    const result = await claim(stub, [`claim ${stub.claim.token}`]);
    expect(result.code).toBe(1);
    expect(result.text).toMatch(sentence);
    expect(result.text.split("\n")).toHaveLength(1);
    expect(result.text).not.toContain(stub.claim.token);
    expect(result.saved).toBe("");
  });

  it("exits 1 with one plain sentence when the Cloud cannot be reached", async () => {
    const stub = await start();
    await stub.close();
    const result = await claim(stub, [`claim ${stub.claim.token}`]);
    expect(result.code).toBe(1);
    expect(result.text).toBe("This server could not reach Seira. Check its internet connection, then run the command again.");
  });

  it("refuses input that is no install command, without calling the Cloud", async () => {
    const stub = await start();
    const callsBefore = stub.calls.length;
    for (const line of ["hello", "claim", "claim sic_short", `claim ${stub.claim.token}x`, `code ${stub.otp}`]) {
      const result = await claim(stub, [line]);
      expect(result.code).toBe(1);
      expect(result.text).toBe("That install command does not look right. Make a new one in the Seira app.");
    }
    const empty = await claim(stub, []);
    expect(empty.code).toBe(1);
    expect(empty.text).toBe("No install command was given.");
    expect(stub.calls.slice(callsBefore).filter((call) => call.includes("install-claims"))).toEqual([]);
  });

  it("refuses a claim from another account than the one this server is signed in to, and signs the new session out", async () => {
    const stub = await start();
    const result = await claim(stub, [`claim ${stub.claim.token}`], "someone@example.test");
    expect(result.code).toBe(1);
    expect(result.keys).toEqual([stub.claim.eventKey]);
    expect(result.text.endsWith("This server is already signed in to another Seira account. Make the command in the Seira app while signed in to that account.")).toBe(true);
    expect((JSON.parse(result.saved) as Record<string, unknown>).companionAccountEmail).toBe("someone@example.test");
    expect(stub.calls.filter((call) => call === "DELETE /api/cloud/desktop/session")).toHaveLength(1);
  });

  it("signs in again when the claim is from the account this server already uses", async () => {
    const stub = await start();
    const result = await claim(stub, [`claim ${stub.claim.token}`], stub.claim.email.toUpperCase());
    expect(result.code, result.text).toBe(0);
    expect(stub.calls).not.toContain("DELETE /api/cloud/desktop/session");
  });

  it("reads one claim line and nothing else", async () => {
    expect(await readClaimLine({ ask: () => undefined, readLine: async () => "claim sic_x\r" })).toBe("sic_x");
    expect(await readClaimLine({ ask: () => undefined, readLine: async () => null })).toBeNull();
    expect(await readClaimLine({ ask: () => undefined, readLine: async () => "claim a b" })).toBe("");
  });
});

describe("login --claim arguments", () => {
  it("takes --claim with --events and no email, and never a token as an argument", () => {
    expect(parseArgs(["login", "--claim", "--events"], {})).toMatchObject({ command: "login", claim: true, events: true });
    expect(parseArgs(["login", "--claim"], {})).toMatchObject({ claim: true });
    for (const argv of [["login", "--claim=sic_abc"], ["login", "--claim", `sic_${"a".repeat(43)}`]]) {
      expect(parseArgs(argv, {})).toEqual({ error: "the install command is read from standard input, not from an argument" });
    }
    expect(parseArgs(["login", "--claim", "--email", "a@example.test"], {})).toHaveProperty("error");
    expect(parseArgs(["login", "--claim", "--relay"], {})).toHaveProperty("error");
    expect(parseArgs(["serve", "--claim"], {})).toHaveProperty("error");
  });
});

import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InstanceConfig, ProviderSnapshot } from "./contracts.ts";
import { CodexSavedResets, parseResetCredits, savedResetsAt, savedResetSource } from "./codex-saved-resets.ts";
import { CodexSessionLost, withCodexAccountSession, type OpenCodexSession } from "./drivers/codex-account-session.ts";
import { codexVersionAtLeast } from "./drivers/codex-release.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const NOW = Date.UTC(2026, 11, 22, 12);
const DAY = 86_400_000;
const SECOND = 1000;
const FAKE_CLI = fileURLToPath(new URL("./testing/fake-codex-app-server.ts", import.meta.url));
const signedIn: ProviderSnapshot = { state: "available", authenticated: true, billing: "subscription", version: "codex-cli 0.167.0" };
const codex: InstanceConfig = { driver: "codex", config: { cli: "codex" } };
const credit = (id: string, expiresAt: number | null, extra: Record<string, unknown> = {}) => ({
  id, resetType: "codexRateLimits", status: "available", grantedAt: NOW / SECOND, expiresAt: expiresAt === null ? null : expiresAt / SECOND, title: null, description: null, ...extra,
});
const answer = (availableCount: unknown, credits: unknown) => ({ rateLimits: {}, rateLimitResetCredits: { availableCount, credits } });

describe("what Codex says about saved resets", () => {
  it("takes the usable ones, with times in milliseconds", () => {
    const parsed = parseResetCredits(answer(2, [credit("a", NOW + DAY), credit("b", null), credit("c", NOW + DAY, { status: "redeemed" }), credit("d", NOW, { resetType: "unknown" })]));
    expect(parsed).toEqual({ available: 2, credits: [{ id: "a", expiresAt: NOW + DAY }, { id: "b", expiresAt: null }] });
  });

  it("keeps a real zero apart from no answer", () => {
    expect(parseResetCredits(answer(0, []))).toEqual({ available: 0, credits: [] });
    for (const unknown of [null, undefined, {}, { rateLimitResetCredits: null }, answer("2", []), answer(-1, []), answer(1.5, null)]) expect(parseResetCredits(unknown)).toBeNull();
  });

  it("counts resets Codex did not list, and drops one that ran out since the read", () => {
    expect(savedResetsAt({ available: 5, credits: null }, NOW)).toEqual({ available: 5, nextExpiresAt: null });
    const read = { available: 3, credits: [{ id: "a", expiresAt: NOW + DAY }, { id: "b", expiresAt: NOW + 2 * DAY }] };
    expect(savedResetsAt(read, NOW)).toEqual({ available: 3, nextExpiresAt: NOW + DAY });
    expect(savedResetsAt(read, NOW + DAY)).toEqual({ available: 2, nextExpiresAt: NOW + 2 * DAY });
  });
});

describe("which AIs are asked", () => {
  it("needs Codex's own ChatGPT sign-in", () => {
    expect(savedResetSource(codex, signedIn)).toMatchObject({ cli: "codex" });
    const refused: Array<[InstanceConfig | undefined, ProviderSnapshot | undefined]> = [
      [undefined, signedIn], [{ driver: "claudeAgent" }, signedIn], [{ ...codex, enabled: false }, signedIn], [{ ...codex, access: "api" }, signedIn],
      [{ driver: "codex", config: { authMode: "chatgpt-plan" } }, signedIn], [{ driver: "codex", config: { endpoint: {} } }, signedIn], [{ driver: "codex", config: { managed: {} } }, signedIn],
      [codex, undefined], [codex, { ...signedIn, authenticated: false }], [codex, { ...signedIn, billing: "metered" }], [codex, { ...signedIn, account: { method: "api-key" } }],
    ];
    for (const [entry, snapshot] of refused) expect(savedResetSource(entry, snapshot)).toBeNull();
  });

  it("needs codex-cli 0.143.0", () => {
    for (const version of ["codex-cli 0.143.0", "codex-cli 0.144.0-alpha.1", "codex-cli 1.0.0"]) expect(savedResetSource(codex, { ...signedIn, version }), version).not.toBeNull();
    for (const version of ["codex-cli 0.142.9", "codex-cli 0.143.0-alpha.2", "codex-cli 0.99.0", "unknown", null]) expect(savedResetSource(codex, { ...signedIn, version }), String(version)).toBeNull();
    expect(codexVersionAtLeast("0.143.0-beta.1", "0.143.0-beta.1")).toBe(true);
  });

  it("never passes an API key on to Codex", () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-synthetic-fixture");
    try { expect(savedResetSource(codex, signedIn)!.env).not.toHaveProperty("OPENAI_API_KEY"); } finally { vi.unstubAllEnvs(); }
  });
});

describe("the readings", () => {
  const harness = (results: unknown[], configs: Record<string, InstanceConfig> = { codex }) => {
    let now = NOW;
    const asked: string[] = [];
    const open: OpenCodexSession = async (source, run) => run({ request: async () => {
      asked.push(source.env.CODEX_HOME ?? "own");
      const next = results.shift();
      if (next instanceof Error) throw next;
      return next;
    } });
    let snapshot: ProviderSnapshot = signedIn;
    const resets = new CodexSavedResets({ configs: () => configs, snapshot: () => snapshot, open, now: () => now });
    return { resets, asked, later: (ms: number) => { now += ms; }, signOut: () => { snapshot = { ...signedIn, authenticated: false }; } };
  };

  it("are kept five minutes, and read at once when asked", async () => {
    const { resets, asked, later } = harness([answer(2, null), answer(1, null), answer(0, [])]);
    expect(resets.known("codex")).toBeUndefined();
    await Promise.all([resets.refresh(), resets.refresh()]);
    expect(resets.known("codex")).toEqual({ available: 2, nextExpiresAt: null });
    later(4 * 60_000);
    await resets.refresh();
    expect(asked).toHaveLength(1);
    await resets.refresh(0);
    expect(resets.known("codex")).toEqual({ available: 1, nextExpiresAt: null });
    later(6 * 60_000);
    await resets.refresh();
    expect(resets.known("codex")).toEqual({ available: 0, nextExpiresAt: null });
  });

  it("become unknown, not zero, when a read fails, and after a sign-out", async () => {
    const { resets, signOut } = harness([answer(2, null), new CodexSessionLost("cut off"), answer(2, null)]);
    await resets.refresh(0);
    await resets.refresh(0);
    expect(resets.known("codex")).toBeUndefined();
    await resets.refresh(0);
    expect(resets.known("codex")).toMatchObject({ available: 2 });
    signOut();
    expect(resets.known("codex")).toBeUndefined();
  });

  it("are read once for two AIs on one sign-in, and apart for two sign-ins", async () => {
    const home = (dir: string): InstanceConfig => ({ ...codex, environment: { CODEX_HOME: dir } });
    const { resets, asked } = harness([answer(2, null), answer(1, null)], { codex: home("/fixture/a"), again: home("/fixture/a"), other: home("/fixture/b") });
    await resets.refresh();
    expect(asked.sort()).toEqual(["/fixture/a", "/fixture/b"]);
    expect(resets.known("again")).toEqual(resets.known("codex"));
  });
});

describe("a real Codex process", () => {
  let home: string, state: string;
  const source = (environment: Record<string, string> = {}) => savedResetSource(
    { driver: "codex", config: { cli: FAKE_CLI }, environment: { HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), FAKE_CODEX_RESETS: state, ...environment } }, signedIn)!;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "seira-codex-resets-"));
    state = join(home, "resets.json");
    mkdirSync(join(home, ".codex"));
    chmodSync(FAKE_CLI, 0o755);
  });
  afterEach(async () => { await removeTempDir(home); });

  it("is asked over app-server and stopped", async () => {
    writeFileSync(state, JSON.stringify({ usedPercent: 40, resetsAt: NOW / SECOND, credits: [credit("a", NOW + DAY)] }));
    const read = await withCodexAccountSession(source(), ({ request }) => request("account/rateLimits/read", undefined, 10_000));
    expect(parseResetCredits(read)).toEqual({ available: 1, credits: [{ id: "a", expiresAt: NOW + DAY }] });
  });

  it("that refuses, or never starts, rejects without its own words", async () => {
    writeFileSync(state, JSON.stringify({ readError: true }));
    await expect(withCodexAccountSession(source(), ({ request }) => request("account/rateLimits/read", undefined, 10_000))).rejects.toThrow("Codex refused the request.");
    await expect(withCodexAccountSession({ ...source(), cli: join(home, "absent") }, async () => 1)).rejects.toBeInstanceOf(CodexSessionLost);
  });
});

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionRegistry } from "./sessions.ts";
import { openSetupCode, SETUP_CODE_TTL_MS, takeSetupCode } from "./setup-code.ts";

const CODE = "7KQ2M9XDH4TP";
let dir: string;
let logs: string[];
const log = (line: string) => { logs.push(line); };
const registryAt = () => new SessionRegistry({ file: join(dir, "sessions.json") });
const open = (registry: SessionRegistry, raw: string | undefined, host: "server" | "desktop" | "hosted" | "cloud" = "server") =>
  openSetupCode({ raw, dataDir: dir, sessions: registry, host, log });

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "seira-setup-code-")); logs = []; });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("takeSetupCode", () => {
  it("returns the trimmed value and removes it from the environment", () => {
    const env: NodeJS.ProcessEnv = { SEIRA_SETUP_CODE: `  ${CODE} \n`, OTHER: "x" };
    expect(takeSetupCode(env)).toBe(CODE);
    expect("SEIRA_SETUP_CODE" in env).toBe(false);
    expect(env.OTHER).toBe("x");
  });

  it("returns nothing for an empty value and still removes it", () => {
    const env: NodeJS.ProcessEnv = { SEIRA_SETUP_CODE: "   " };
    expect(takeSetupCode(env)).toBeUndefined();
    expect("SEIRA_SETUP_CODE" in env).toBe(false);
    expect(takeSetupCode({})).toBeUndefined();
  });
});

describe("openSetupCode", () => {
  it("does nothing without a value", () => {
    const registry = registryAt();
    open(registry, undefined);
    expect(registry.openPairings()).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("opens an admin and client pairing for the code, in any spelling", () => {
    const registry = registryAt();
    const before = Date.now();
    open(registry, "7kq2-m9xd-h4tp");
    const [pairing] = registry.openPairings();
    expect(pairing?.scopes).toEqual(["admin", "client"]);
    expect(pairing?.label).toBe("Setup");
    expect(pairing!.expiresAt - before).toBeGreaterThanOrEqual(SETUP_CODE_TTL_MS - 1000);
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain(CODE);
    const result = registry.exchange({ code: CODE, label: "Browser", source: "10.0.0.9" });
    expect(result.ok).toBe(true);
  });

  it("records the code before the session is issued", () => {
    const registry = registryAt();
    let recordedAtIssue: string | null = null;
    registry.onSessionIssued(() => { recordedAtIssue = existsSync(join(dir, "setup-code.json")) ? readFileSync(join(dir, "setup-code.json"), "utf8") : null; });
    open(registry, CODE);
    registry.exchange({ code: CODE, label: "Browser", source: "10.0.0.9" });
    const used = JSON.parse(recordedAtIssue!) as { used: string[] };
    expect(used.used).toHaveLength(1);
    expect(used.used[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(logs.at(-1)).toMatch(/no longer valid/);
    expect(logs.join("\n")).not.toContain(CODE);
  });

  it("does not open again after a restart", () => {
    const first = registryAt();
    open(first, CODE);
    first.exchange({ code: CODE, label: "Browser", source: "10.0.0.9" });
    logs = [];
    const restarted = registryAt();
    open(restarted, CODE);
    expect(restarted.openPairings()).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/already used/);
  });

  it("opens a new value after the old one is used", () => {
    const first = registryAt();
    open(first, CODE);
    first.exchange({ code: CODE, label: "Browser", source: "10.0.0.9" });
    const restarted = registryAt();
    open(restarted, "23456789ABCD");
    expect(restarted.openPairings()).toHaveLength(1);
  });

  it("rejects a value that is not a pairing code and does not print it", () => {
    const registry = registryAt();
    open(registry, "not-my-code-value");
    expect(registry.openPairings()).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("7KQ2-M9XD-H4TP");
    expect(logs[0]).not.toContain("not-my-code-value");
  });

  it.each(["desktop", "hosted", "cloud"] as const)("ignores the value on host %s", (host) => {
    const registry = registryAt();
    open(registry, CODE, host);
    expect(registry.openPairings()).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain(CODE);
  });

  it("does not open when the record is unreadable", () => {
    writeFileSync(join(dir, "setup-code.json"), "{not json");
    const registry = registryAt();
    open(registry, CODE);
    expect(registry.openPairings()).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/cannot be read/);
  });

  it("writes the record with mode 0600", () => {
    const registry = registryAt();
    open(registry, CODE);
    registry.exchange({ code: CODE, label: "Browser", source: "10.0.0.9" });
    if (process.platform !== "win32") expect(statSync(join(dir, "setup-code.json")).mode & 0o777).toBe(0o600);
  });
});

import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CodexResetUse, readAccountLimit, type ResetRequest } from "./codex-reset-use.ts";
import type { SavedCodexResetsConfig } from "./saved-resets-config.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const FAKE_CLI = fileURLToPath(new URL("./testing/fake-codex-app-server.ts", import.meta.url));
const NOW = Date.UTC(2026, 11, 22, 12), HOUR = 3_600_000, DAY = 24 * HOUR, SECOND = 1000;
const credit = (id: string, expiresAt: number | null) => ({ id, resetType: "codexRateLimits", status: "available", grantedAt: NOW / SECOND, expiresAt: expiresAt === null ? null : expiresAt / SECOND });
type Call = { idempotencyKey: string; creditId: string | null; outcome: string };

describe("using a saved Codex reset", () => {
  let dir: string, state: string, file: string, now: number, settings: SavedCodexResetsConfig;
  const write = (next: Record<string, unknown>) => writeFileSync(state, JSON.stringify({ usedPercent: 100, resetsAt: (NOW + 3 * HOUR) / SECOND, credits: [credit("late", NOW + 9 * DAY), credit("soon", NOW + 5 * DAY), credit("open", null)], ...next }));
  const change = (next: Record<string, unknown>) => writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, "utf8")), ...next }));
  const calls = (): Call[] => JSON.parse(readFileSync(state, "utf8")).calls ?? [];
  const journal = () => JSON.parse(readFileSync(file, "utf8"));
  const homes: Record<string, string> = {};
  const build = () => new CodexResetUse({ file, settings: () => settings, now: () => now, source: (engine) => engine === "claude" ? null
    : { cli: FAKE_CLI, env: { ...process.env, HOME: dir, USERPROFILE: dir, CODEX_HOME: homes[engine] ?? join(dir, ".codex"), FAKE_CODEX_RESETS: state } } });
  const person: ResetRequest = { engine: "codex", by: "person" }, automatic: ResetRequest = { engine: "codex", by: "automatic", startedAt: NOW };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "seira-reset-use-"));
    state = join(dir, "resets.json"); file = join(dir, "codex-reset-uses.json");
    now = NOW; settings = { enabled: true };
    write({});
  });
  afterEach(async () => { vi.restoreAllMocks(); await removeTempDir(dir); });

  it("uses the one that ends first and says how many are left", async () => {
    expect(await build().use(person)).toMatchObject({ outcome: "reset", left: 2, shared: false });
    expect(calls()).toMatchObject([{ creditId: "soon", outcome: "reset" }]);
    expect(journal()).toMatchObject({ pending: [], uses: [{ by: "person", at: NOW, reset: true }] });
  });

  it("keeps its journal private and names no account in it", async () => {
    await build().use(person);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).not.toMatch(/example\.test|soon|\.codex/);
  });

  it("lets OpenAI pick only for the person, when Codex names none", async () => {
    write({ credits: undefined, availableCount: 2 });
    expect(await build().use(automatic)).toEqual({ outcome: "unavailable" });
    expect(await build().use(person)).toMatchObject({ outcome: "reset", left: 1 });
    expect(calls()).toMatchObject([{ creditId: null }]);
  });

  it("spends nothing when a read fails, when none is left, or when the limit is another one or none", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [[{ readError: true }, "unavailable"], [{ noCreditsField: true }, "unavailable"], [{ credits: [] }, "noCredit"], [{ usedPercent: 99 }, "notAtLimit"]];
    for (const [next, outcome] of cases) {
      write(next);
      for (const request of [person, automatic]) expect(await build().use(request), outcome).toEqual({ outcome });
      expect(calls()).toEqual([]);
    }
    expect(await build().use({ ...person, engine: "claude" })).toEqual({ outcome: "unavailable" });
    expect(existsSync(file)).toBe(false);
  });

  it("waits for a limit that resets within the hour, or at an unknown time", async () => {
    for (const resetsAt of [(NOW + HOUR) / SECOND, null]) {
      write({ resetsAt });
      expect(await build().use(automatic)).toEqual({ outcome: "notAllowed" });
    }
    write({ resetsAt: (NOW + HOUR) / SECOND + 60 });
    expect(await build().use(automatic)).toMatchObject({ outcome: "reset" });
  });

  it("does nothing by itself while the setting is off, but answers the person", async () => {
    settings = { enabled: false };
    expect(await build().use(automatic)).toEqual({ outcome: "notAllowed" });
    expect(calls()).toEqual([]);
    expect(await build().use(person)).toMatchObject({ outcome: "reset" });
  });

  it("keeps as many as the owner asked, unless one ends within 12 hours", async () => {
    settings = { enabled: true, keep: 2 };
    write({ credits: [credit("a", NOW + DAY), credit("b", NOW + 2 * DAY)] });
    expect(await build().use(automatic)).toEqual({ outcome: "notAllowed" });
    write({ credits: [credit("a", NOW + 12 * HOUR), credit("b", NOW + 2 * DAY)] });
    expect(await build().use(automatic)).toMatchObject({ outcome: "reset", left: 1 });
    write({ credits: [credit("a", NOW + DAY), credit("b", NOW + 2 * DAY), credit("c", null)], resetsAt: (NOW + 9 * HOUR) / SECOND });
    now += 2 * HOUR;
    expect(await build().use({ ...automatic, startedAt: now })).toMatchObject({ outcome: "reset" });
    write({ credits: [credit("a", NOW + DAY)] });
    now += 2 * HOUR;
    expect(await build().use(person)).toMatchObject({ outcome: "reset", left: 0 });
  });

  it("uses one for turns that stop together, and answers each of them", async () => {
    homes.second = join(dir, "second");
    const resets = build();
    const all = await Promise.all([resets.use(automatic), resets.use(automatic), resets.use({ ...automatic, engine: "second" })]);
    expect(all).toMatchObject([{ outcome: "reset", shared: false, left: 2 }, { outcome: "reset", shared: true, left: 2 }, { outcome: "reset", shared: true, left: 2 }]);
    expect(calls()).toHaveLength(1);
    expect(await resets.use({ ...automatic, startedAt: now + 1 })).toEqual({ outcome: "notAtLimit" });
  });

  it("answers a turn whose refusal arrives after the reset, but not one that began after it", async () => {
    const resets = build(), startedAt = now;
    now += 2_000;
    await resets.use(automatic);
    now += 30_000;
    expect(await resets.use({ ...automatic, startedAt })).toMatchObject({ outcome: "reset", shared: true });
    expect(await resets.use({ ...automatic, startedAt: now })).toEqual({ outcome: "notAtLimit" });
    expect(calls()).toHaveLength(1);
  });

  it("rests a minute after any attempt and an hour between automatic ones", async () => {
    await build().use(automatic);
    change({ usedPercent: 100 });
    now += 59_000;
    expect(await build().use(person)).toEqual({ outcome: "cooldown" });
    now += 2_000;
    expect(await build().use({ ...automatic, startedAt: now })).toEqual({ outcome: "cooldown" });
    now += HOUR;
    expect(await build().use({ ...automatic, startedAt: now })).toMatchObject({ outcome: "reset", left: 1 });
  });

  it("repeats an attempt that got no answer under the same key, also after a restart", async () => {
    change({ consume: "exit" });
    expect(await build().use(automatic)).toEqual({ outcome: "unsure" });
    expect(journal().pending).toMatchObject([{ creditId: "soon", key: calls()[0]!.idempotencyKey }]);
    change({ consume: "error" });
    now += 61_000;
    expect(await build().use(automatic)).toEqual({ outcome: "unsure" });
    change({ consume: undefined, credits: [credit("sooner", NOW + DAY), credit("soon", NOW + 5 * DAY)] });
    now += 61_000;
    expect(await build().use(automatic)).toMatchObject({ outcome: "reset", left: 1 });
    expect(new Set(calls().map((call) => `${call.idempotencyKey} ${call.creditId}`)).size).toBe(1);
    expect(calls().map((call) => call.outcome)).toEqual(["exit", "error", "reset"]);
  });

  it("holds the owner's number for an automatic repeat too, and leaves the attempt to the person", async () => {
    change({ consume: "exit", credits: [credit("soon", NOW + 5 * DAY), credit("late", NOW + 9 * DAY)] });
    expect(await build().use(automatic)).toEqual({ outcome: "unsure" });
    change({ consume: undefined });
    settings = { enabled: true, keep: 2 };
    now += 61_000;
    expect(await build().use(automatic)).toEqual({ outcome: "notAllowed" });
    expect(calls()).toHaveLength(1);
    expect(journal().pending).toHaveLength(1);
    expect(await build().use(person)).toMatchObject({ outcome: "reset", left: 1 });
    expect(new Set(calls().map((call) => call.idempotencyKey)).size).toBe(1);
  });

  it("does not repeat one by itself when the owner keeps some and Codex names no count", async () => {
    write({ availableCount: 2, consume: "exit", credits: undefined });
    expect(await build().use(person)).toEqual({ outcome: "unsure" });
    settings = { enabled: true, keep: 2 };
    now += 61_000;
    expect(await build().use(automatic)).toEqual({ outcome: "notAllowed" });
  });

  it("finds a reset whose answer was lost without asking again", async () => {
    change({ consume: "spend-then-exit" });
    expect(await build().use(automatic)).toEqual({ outcome: "unsure" });
    expect(await build().use(automatic)).toMatchObject({ outcome: "reset", shared: false, left: 2 });
    expect(calls()).toHaveLength(1);
    expect(journal().pending).toEqual([]);
  });

  it("asks under the same key when Codex does not name the credits, and takes 'already used' as done only once the limit is over", async () => {
    write({ credits: undefined, availableCount: 2, consume: "spend-then-error" });
    expect(await build().use(person)).toEqual({ outcome: "unsure" });
    change({ usedPercent: 100, consume: undefined });
    now += 61_000;
    expect(await build().use(person)).toEqual({ outcome: "alreadyRedeemed" });
    expect(new Set(calls().map((call) => call.idempotencyKey)).size).toBe(1);
    now += 61_000;
    expect(await build().use(person)).toMatchObject({ outcome: "reset", left: 0 });
    expect(new Set(calls().map((call) => call.idempotencyKey)).size).toBe(2);
  });

  it("tells OpenAI's other answers apart and forgets the attempt", async () => {
    for (const [consume, outcome] of [["nothingToReset", "nothingToReset"], ["noCredit", "noCredit"], ["alreadyRedeemed", "alreadyRedeemed"], ["refuse", "refused"]] as const) {
      change({ consume });
      expect(await build().use(person)).toEqual({ outcome });
      expect(journal().pending).toEqual([]);
      now += 61_000;
    }
    change({ consume: "somethingNew" });
    expect(await build().use(person)).toEqual({ outcome: "unsure" });
    expect(journal().pending).toHaveLength(1);
  });

  it("does not ask Codex when the attempt can't be written down or read back", async () => {
    writeFileSync(file, "{ cut off");
    expect(await build().use(person)).toEqual({ outcome: "unavailable" });
    file = join(dir, "missing-folder", "uses.json");
    expect(await build().use(person)).toEqual({ outcome: "unavailable" });
    expect(calls()).toEqual([]);
  });

  it("logs nothing Codex said", async () => {
    const said = [vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log")].map((spy) => spy.mockImplementation(() => undefined));
    change({ consume: "error" });
    await build().use(person);
    for (const spy of said) expect(spy).not.toHaveBeenCalled();
  });
});

describe("which limit stopped the account", () => {
  const bucket = (extra: Record<string, unknown>) => ({ rateLimits: { primary: { usedPercent: 100, resetsAt: 20 }, secondary: { usedPercent: 100, resetsAt: 30 }, ...extra } });

  it("waits for the last full window, and knows no time when one gives none", () => {
    expect(readAccountLimit(bucket({}))).toEqual({ limit: "full", resetsAt: 30_000 });
    expect(readAccountLimit(bucket({ secondary: { usedPercent: 60, resetsAt: 30 } }))).toEqual({ limit: "full", resetsAt: 20_000 });
    expect(readAccountLimit(bucket({ secondary: { usedPercent: 100, resetsAt: null } }))).toEqual({ limit: "full", resetsAt: null });
    expect(readAccountLimit({})).toBeNull();
  });

  it("knows the ones a reset does not lift", () => {
    expect(readAccountLimit(bucket({ spendControlReached: true }))).toMatchObject({ limit: "other" });
    expect(readAccountLimit(bucket({ rateLimitReachedType: "workspace_member_usage_limit_reached" }))).toMatchObject({ limit: "other" });
  });

  it("reads Codex's own bucket, not another product's", () => {
    expect(readAccountLimit({ ...bucket({}), rateLimitsByLimitId: { codex: { primary: { usedPercent: 10, resetsAt: 20 }, secondary: null } } })).toEqual({ limit: "open", resetsAt: null });
  });
});

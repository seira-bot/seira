import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ResetRequest, ResetUse } from "../codex-reset-use.ts";
import type { StoppedTurn } from "../quota-switch.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createSavedResetUse, type SavedResetUseDeps } from "./saved-reset-use.ts";

const NOW = Date.UTC(2026, 11, 22, 12);
const OWNER = { kind: "loopback" } as const;
const reset = (left: number, shared = false): ResetUse => ({ outcome: "reset", left, shared, credits: { available: left, credits: [] } });

describe("around a saved reset", () => {
  let dir: string, now: number, enabled: boolean, answers: ResetUse[], blocked: number | null, resetsAt: number | null;
  let timers: Array<{ at: number; run: () => void }>;
  const use = vi.fn(async (_request: ResetRequest): Promise<ResetUse> => answers.shift() ?? { outcome: "unavailable" });
  const resume = vi.fn<SavedResetUseDeps["resume"]>(async () => true);
  const note = vi.fn(), record = vi.fn(), wasReset = vi.fn(), stopWaiting = vi.fn();
  const build = () => createSavedResetUse({
    file: join(dir, "limit-stopped.json"), resets: { use }, resume, note, record, stopWaiting, enabled: (threadId) => enabled && threadId !== "guest", now: () => now,
    saved: { source: (engine) => engine.startsWith("codex") ? { cli: "codex", env: {} } : null, sameAccount: (one, two) => one !== "codexOther" && two !== "codexOther" && two !== "claude", note: vi.fn(), refresh: async () => {} },
    clock: { blockedUntil: () => blocked, limit: (engine) => resetsAt === null ? undefined : { engine, name: "Codex", driver: "codex", blocked: true, usedPercent: 100, resetsAt, window: "weekly" }, wasReset, refresh: async () => {} },
    engines: () => ["claude", "codex", "codexTwin", "codexOther"], engineName: () => "Codex", botName: (id) => id === "wren" ? "Wren" : "Finch",
    later: (ms, run) => { timers.push({ at: now + ms, run }); },
  });
  const stop = (threadId: string, extra: Partial<StoppedTurn> = {}): StoppedTurn => ({ botId: "wren", threadId, engine: "codex", messageId: `m-${threadId}`, at: now, ...extra });
  const lines = () => resume.mock.calls.map(([turn, line]) => [turn.threadId, line.text]);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const pass = async (ms: number) => {
    now += ms;
    for (const timer of timers.splice(0)) if (timer.at <= now) timer.run(); else timers.push(timer);
    await settle();
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "seira-saved-reset-"));
    now = NOW; enabled = true; answers = []; blocked = null; resetsAt = null; timers = [];
    vi.clearAllMocks();
    resume.mockResolvedValue(true);
  });
  afterEach(() => removeTempDir(dir));

  it("does nothing by itself while the setting is off", async () => {
    enabled = false;
    expect(await build().turnStopped(stop("a"))).toBe(false);
    expect(use).not.toHaveBeenCalled();
    expect(await build().turnStopped(stop("b", { engine: "claude" }))).toBe(false);
  });

  it("never spends one by itself for a guest's or a member's conversation", async () => {
    expect(await build().turnStopped(stop("guest"))).toBe(false);
    expect(use).not.toHaveBeenCalled();
  });

  it("carries the stopped conversation on, says what was used and records it", async () => {
    answers = [reset(1)];
    expect(await build().turnStopped(stop("a"))).toBe(true);
    expect(use).toHaveBeenCalledWith({ engine: "codex", by: "automatic", startedAt: NOW });
    expect(lines()).toEqual([["a", "1 Codex reset used, 1 left. Wren is carrying on."]]);
    expect(wasReset.mock.calls.map(([engine]) => engine)).toEqual(["codex", "codexTwin"]);
    expect(stopWaiting).toHaveBeenCalledWith("wren", "a");
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ category: "engine", action: "engine.use-saved-reset", target: { kind: "engine", id: "codex", name: "Codex" }, after: { left: 1, automatic: true } }));
  });

  it("starts the others that waited one after another, on that account only", async () => {
    enabled = false;
    const host = build();
    for (const turn of [stop("a"), stop("b", { botId: "finch" }), stop("twin", { engine: "codexTwin" }), stop("other", { engine: "codexOther" })]) await host.turnStopped(turn);
    answers = [reset(1)];
    expect(await host.usedByPerson("codex", { botId: "wren", threadId: "a" }, OWNER)).toEqual({ outcome: "reset", left: 1, continued: true });
    expect(lines()).toHaveLength(1);
    expect(stopWaiting.mock.calls.map(([, thread]) => thread)).toEqual(["a", "b", "twin"]);
    expect(stopWaiting.mock.invocationCallOrder[2]).toBeLessThan(wasReset.mock.invocationCallOrder[0]!);
    await pass(5_000);
    expect(lines().slice(1)).toEqual([["b", "Codex's limit was reset with a saved reset. Finch is carrying on."]]);
    await pass(5_000);
    expect(lines().map(([thread]) => thread)).toEqual(["a", "b", "twin"]);
    await pass(60_000);
    expect(lines()).toHaveLength(3);
  });

  it("reports one use when two turns stopped together, and carries both on", async () => {
    answers = [reset(1), reset(1, true)];
    const host = build();
    expect(await Promise.all([host.turnStopped(stop("a")), host.turnStopped(stop("b"))])).toEqual([true, true]);
    await pass(10_000);
    expect(lines().map(([thread]) => thread)).toEqual(["a", "b"]);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("carries on a conversation whose refusal arrives after the reset, and ends the hold it left", async () => {
    answers = [reset(1), reset(1, true)];
    const host = build(), startedAt = now;
    await host.turnStopped(stop("a"));
    now += 1_000;
    blocked = now + 3_600_000;
    wasReset.mockClear();
    wasReset.mockImplementation(() => { blocked = null; });
    expect(await host.turnStopped(stop("b", { startedAt }))).toBe(true);
    expect(use).toHaveBeenLastCalledWith({ engine: "codex", by: "automatic", startedAt });
    expect(wasReset).toHaveBeenCalledWith("codex");
    await pass(5_000);
    expect(lines().map(([thread]) => thread)).toEqual(["a", "b"]);
    wasReset.mockReset();
  });

  it("carries on a conversation that is due while another's late refusal holds the AI", async () => {
    for (const third of [{ shared: true }, { shared: false }]) {
      answers = [reset(1), reset(1, true)];
      resume.mockClear();
      wasReset.mockReset();
      const host = build(), startedAt = now;
      await host.turnStopped(stop("a"));
      now += 1_000;
      expect(await host.turnStopped(stop("b", { startedAt }))).toBe(true);
      expect(stopWaiting).toHaveBeenLastCalledWith("wren", "b");
      let answer!: (use: ResetUse) => void;
      blocked = now + 3_600_000;
      wasReset.mockImplementation(() => { blocked = null; });
      if (third.shared) use.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      else enabled = false;
      const last = host.turnStopped(stop("c", { startedAt }));
      for (let look = 0; look < (third.shared ? 6 : 2); look++) await pass(5_000);
      expect(lines().map(([thread]) => thread)).toEqual(["a"]);
      if (third.shared) answer(reset(1, true));
      else blocked = null;
      await last;
      await pass(5_000);
      await pass(5_000);
      expect(lines().map(([thread]) => thread)).toEqual(third.shared ? ["a", "b", "c"] : ["a", "b"]);
      blocked = null;
      enabled = true;
    }
    wasReset.mockReset();
  });

  it("leaves the ones that are due waiting when the limit is back", async () => {
    enabled = false;
    const host = build();
    await host.turnStopped(stop("a"));
    answers = [reset(0), reset(0)];
    await host.usedByPerson("codex", null, OWNER);
    blocked = now + 1;
    await pass(5_000);
    expect(resume).not.toHaveBeenCalled();
    blocked = null;
    await host.usedByPerson("codex", { botId: "wren", threadId: "a" }, OWNER);
    expect(lines().map(([thread]) => thread)).toEqual(["a"]);
  });

  it("asks once more after an answer that was lost", async () => {
    answers = [{ outcome: "unsure" }, reset(1)];
    expect(await build().turnStopped(stop("a"))).toBe(false);
    await pass(61_000);
    expect(use).toHaveBeenCalledTimes(2);
    expect(lines()).toHaveLength(1);
    answers = [{ outcome: "unsure" }, { outcome: "unsure" }];
    await build().turnStopped(stop("b"));
    await pass(61_000);
    await pass(61_000);
    expect(use).toHaveBeenCalledTimes(4);
  });

  it("knows after a restart what waited, but not what went on", async () => {
    enabled = false;
    const before = build();
    await before.turnStopped(stop("a"));
    await before.turnStopped(stop("b"));
    before.turnWorked("b", "codex", now - 1);
    if (process.platform !== "win32") expect(statSync(join(dir, "limit-stopped.json")).mode & 0o777).toBe(0o600);
    answers = [reset(2)];
    expect(await build().usedByPerson("codex", { botId: "wren", threadId: "a" }, OWNER)).toMatchObject({ continued: true });
    await pass(60_000);
    expect(lines().map(([thread]) => thread)).toEqual(["a"]);
  });

  it("never sends a message again that an earlier limit stopped", async () => {
    enabled = false;
    const HOUR = 3_600_000, ends: Record<string, (host: ReturnType<typeof build>) => void> = {
      "its reset time passed": () => { now = NOW + 6 * HOUR; },
      "the limit reset early": (host) => { host.limitsRead(); host.opened("codexTwin"); },
      "another conversation worked": (host) => host.turnWorked("elsewhere", "codexTwin", now),
    };
    for (const [why, end] of Object.entries(ends)) {
      now = NOW; resetsAt = NOW + 5 * HOUR;
      const host = build();
      await host.turnStopped(stop("old"));
      host.limitsRead();
      now += HOUR;
      resetsAt = null;
      end(host);
      now += 24 * HOUR;
      await host.turnStopped(stop("new"));
      answers = [reset(1)];
      await host.usedByPerson("codex", null, OWNER);
      await pass(60_000);
      expect(lines().map(([thread]) => thread), why).toEqual(["new"]);
      resume.mockClear();
    }
  });

  it("keeps a stop while its limit lasts", async () => {
    enabled = false;
    resetsAt = NOW + 3 * 86_400_000;
    const host = build();
    await host.turnStopped(stop("a"));
    host.limitsRead();
    now += 2 * 86_400_000;
    host.turnWorked("elsewhere", "codexOther", now);
    host.turnWorked("long-running", "codex", NOW - 1);
    host.limitsRead();
    answers = [reset(1)];
    await build().usedByPerson("codex", null, OWNER);
    await pass(60_000);
    expect(lines().map(([thread]) => thread)).toEqual(["a"]);
  });

  it("carries on the others although the first already works", async () => {
    answers = [reset(1)];
    const host = build();
    enabled = false;
    await host.turnStopped(stop("b"));
    enabled = true;
    await host.turnStopped(stop("a"));
    host.turnWorked("a", "codex", now + 1);
    host.opened("codex");
    await pass(10_000);
    expect(lines().map(([thread]) => thread)).toEqual(["a", "b"]);
  });

  it("still says a reset was used when the conversation does not carry on", async () => {
    answers = [reset(1), reset(0)];
    resume.mockResolvedValue(false);
    expect(await build().turnStopped(stop("a"))).toBe(true);
    expect(await build().usedByPerson("codex", { botId: "wren", threadId: "unknown" }, OWNER)).toEqual({ outcome: "reset", left: 0, continued: false });
    expect(note.mock.calls).toEqual([["a", "chat.notice.savedResetUsed", { engine: "Codex", left: 1 }], ["unknown", "chat.notice.savedResetUsed", { engine: "Codex", left: 0 }]]);
  });

  it("tells the person each other answer, and lets turns through once the limit is over", async () => {
    for (const outcome of ["notAtLimit", "nothingToReset", "noCredit", "alreadyRedeemed", "unsure", "cooldown"] as const) {
      answers = [{ outcome }];
      wasReset.mockClear();
      expect(await build().usedByPerson("codex", null, OWNER)).toEqual({ outcome });
      expect(wasReset.mock.calls.length > 0, outcome).toBe(outcome === "notAtLimit" || outcome === "nothingToReset");
    }
    expect(record).not.toHaveBeenCalled();
  });
});

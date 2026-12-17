import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FLAG_RULES } from "../shared/usage-flags.ts";
import { botUsuals, flagRun, median, runFacts, type BotUsual, type RunFacts } from "./usage-flags.ts";
import { monthKey, type UsageRow } from "./usage-ledger.ts";
import { linkTurns, summarizeRoot } from "./usage-trace/build.ts";
import { createTraceService } from "./usage-trace/service.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const facts = (over: Partial<RunFacts> = {}): RunFacts => ({
  botId: "scout", startedAt: Date.UTC(2026, 11, 10), running: false, timed: true, durationMs: 2 * MINUTE, tokens: 100_000,
  input: 80_000, cachedInput: 60_000, complete: true, tools: 10, toolErrors: 0, endedWithError: false, contextShare: 0.4, ...over,
});
const usual: BotUsual = { durationMs: 2 * MINUTE, tokens: 100_000 };
const kinds = (run: RunFacts, against = usual) => flagRun(run, against).map((flag) => flag.kind);

describe("flag rules", () => {
  it("leaves an ordinary run alone", () => {
    expect(flagRun(facts(), usual)).toEqual([]);
  });

  it("flags a run over three times its bot's usual time only past ten minutes", () => {
    expect(flagRun(facts({ durationMs: 31 * MINUTE }), { durationMs: 10 * MINUTE, tokens: null })).toEqual([{ kind: "long", durationMs: 31 * MINUTE, medianMs: 10 * MINUTE }]);
    expect(kinds(facts({ durationMs: 9 * MINUTE }), { durationMs: MINUTE, tokens: null }), "nine times the usual, under ten minutes").toEqual([]);
    expect(kinds(facts({ durationMs: 29 * MINUTE }), { durationMs: 10 * MINUTE, tokens: null })).toEqual([]);
    expect(kinds(facts({ durationMs: 60 * MINUTE, timed: false }), { durationMs: MINUTE, tokens: null }), "an untimed run has no time").toEqual([]);
  });

  it("flags a run over three times its bot's usual tokens", () => {
    expect(flagRun(facts({ tokens: 301_000 }), usual)).toEqual([{ kind: "heavy", tokens: 301_000, median: 100_000 }]);
    expect(kinds(facts({ tokens: 300_000 }), usual)).toEqual([]);
  });

  it("flags three tool errors, two or more that are a fifth of the calls, or a run that ended with an error", () => {
    expect(flagRun(facts({ tools: 40, toolErrors: 3 }), usual)).toEqual([{ kind: "errors", toolErrors: 3, tools: 40, endedWithError: false }]);
    expect(kinds(facts({ tools: 10, toolErrors: 2 }), usual)).toEqual(["errors"]);
    expect(kinds(facts({ tools: 11, toolErrors: 2 }), usual)).toEqual([]);
    expect(kinds(facts({ tools: 4, toolErrors: 1 }), usual), "one failed call").toEqual([]);
    expect(flagRun(facts({ endedWithError: true }), usual)).toEqual([{ kind: "errors", toolErrors: 0, tools: 10, endedWithError: true }]);
  });

  it("flags a big prompt that mostly missed the cache, when the engine reported its cache", () => {
    expect(flagRun(facts({ input: 60_000, cachedInput: 6_000 }), usual)).toEqual([{ kind: "cache", cachedShare: 0.1, input: 60_000 }]);
    expect(kinds(facts({ input: 40_000, cachedInput: 0 }), usual), "a small prompt").toEqual([]);
    expect(kinds(facts({ input: 60_000, cachedInput: 0, complete: false }), usual), "the engine reported only part of the usage").toEqual([]);
  });

  it("flags a context over 85% of the window", () => {
    expect(flagRun(facts({ contextShare: 0.9 }), usual)).toEqual([{ kind: "context", share: 0.9 }]);
    expect(kinds(facts({ contextShare: 0.85 }), usual)).toEqual([]);
    expect(kinds(facts({ contextShare: null }), usual)).toEqual([]);
  });

  it("never flags a run that is still going", () => {
    expect(flagRun(facts({ running: true, endedWithError: true, contextShare: 1 }), usual)).toEqual([]);
  });
});

describe("a bot's usual run", () => {
  it("is the median of its finished runs since the start of the baseline, once it has ten", () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    const since = Date.UTC(2026, 10, 15);
    const nine = Array.from({ length: FLAG_RULES.baselineRuns - 1 }, (_, index) => facts({ durationMs: (index + 1) * MINUTE, tokens: (index + 1) * 1_000 }));
    expect(botUsuals(nine, since).get("scout")).toEqual({ durationMs: null, tokens: null });
    const runs = [
      ...nine,
      facts({ durationMs: 10 * MINUTE, tokens: 10_000 }),
      facts({ durationMs: 500 * MINUTE, tokens: 900_000, startedAt: since - 1 }),
      facts({ durationMs: 500 * MINUTE, tokens: 900_000, running: true }),
      facts({ botId: "pepper", durationMs: MINUTE }),
    ];
    expect(botUsuals(runs, since).get("scout")).toEqual({ durationMs: 5.5 * MINUTE, tokens: 5_500 });
    expect(botUsuals(runs, since).get("pepper")).toEqual({ durationMs: null, tokens: null });
    const untimed = runs.slice(0, 10).map((run) => ({ ...run, timed: false }));
    expect(botUsuals(untimed, since).get("scout"), "untimed runs give no usual time").toEqual({ durationMs: null, tokens: 5_500 });
  });
});

describe("flagged runs from the ledger", () => {
  let dataDir = "";
  afterEach(() => { if (dataDir) rmSync(dataDir, { recursive: true, force: true }); });

  const end = Date.UTC(2026, 11, 17, 12);
  function row(turnId: string, startedAt: number, durationMs: number, extra: Partial<UsageRow> = {}): UsageRow {
    return {
      at: new Date(startedAt + durationMs).toISOString(), botId: "scout", botName: "Scout", threadId: "t-scout", instanceId: "claude",
      driverKind: "claude", model: "claude-sonnet-5-5", input: 20_000, output: 2_000, cachedInput: 15_000, costUsd: 0.2, costSource: "reported",
      trigger: { kind: "owner" }, turnId, startedAt: new Date(startedAt).toISOString(), endedAt: new Date(startedAt + durationMs).toISOString(),
      steps: 2, tools: 5, toolErrors: 0, usageStatus: "complete", ...extra,
    };
  }

  it("lists the period's runs that stand out against the 30 days before its end, most flags first", async () => {
    dataDir = mkdtempSync(join(tmpdir(), "seira-usage-flags-"));
    mkdirSync(join(dataDir, "usage"));
    const rows: UsageRow[] = [];
    for (let day = 1; day <= 12; day += 1) rows.push(row(`usual-${day}`, end - (day + 3) * DAY, 3 * MINUTE));
    rows.push(row("long", end - 2 * DAY, 40 * MINUTE, { input: 55_000, cachedInput: 5_500, costUsd: 1.5 }));
    rows.push(row("broken", end - DAY, 2 * MINUTE, { tools: 6, toolErrors: 4, outcome: { status: "error", reason: "overloaded" }, costUsd: 0.1 }));
    rows.push(row("hidden", end - DAY, 60 * MINUTE, { threadId: "t-private", toolErrors: 5 }));
    rows.push(row("before", end - 20 * DAY, 2 * MINUTE, { toolErrors: 5 }));
    for (const item of rows) appendFileSync(join(dataDir, "usage", `${monthKey(new Date(item.at))}.jsonl`), `${JSON.stringify(item)}\n`);

    const service = createTraceService({
      dataDir, recorder: { liveTurns: () => [] }, liveBot: () => null, now: () => end,
      messages: () => [{ id: "m1", role: "user", kind: "text", text: "Tidy the CRM", at: end - 3 * DAY }],
    });
    const range = { from: new Date(end - 3 * DAY), to: new Date(end) };
    const flagged = await service.flagged(range, (threadId) => threadId !== "t-private");
    expect(flagged.count).toBe(2);
    expect(flagged.runs.map((run) => [run.id, run.flags.map((flag) => flag.kind)])).toEqual([
      ["t-scout~long", ["long", "cache"]],
      ["t-scout~broken", ["errors"]],
    ]);
    expect(flagged.runs[0]).toMatchObject({ title: "Tidy the CRM", threadId: "t-scout", botId: "scout", botName: "Scout", durationMs: 40 * MINUTE, costUsd: 1.5 });
    expect(flagged.runs[0]!.flags[0]).toEqual({ kind: "long", durationMs: 40 * MINUTE, medianMs: 3 * MINUTE });
    expect(flagged.runs[1]!.flags[0]).toEqual({ kind: "errors", toolErrors: 4, tools: 6, endedWithError: true });
  });

  it("takes the fullest context of any turn in the run", () => {
    const start = end - DAY;
    const roots = linkTurns([
      row("chief", start, MINUTE, { contextTokens: 50_000, contextWindow: 200_000 }),
      row("helper", start + 1_000, 30_000, { threadId: "t-helper", parent: { threadId: "t-scout", turnId: "chief" }, contextTokens: 180_000, contextWindow: 200_000 }),
    ], [], () => null);
    expect(roots).toHaveLength(1);
    expect(runFacts(roots[0]!, summarizeRoot(roots[0]!, "", end)).contextShare).toBe(0.9);
  });
});

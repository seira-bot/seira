// @vitest-environment happy-dom
// Settings' Spending: Overview shows the totals against the days before and a bar per day; Details shows where it went and the runs.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const totals = (over: Record<string, number | null>) => ({
  durationMs: 600_000, costUsd: 2, tokens: 1_000_000, input: 800_000, cachedInput: 400_000, output: 200_000, steps: 12, tools: 30, errors: 0, ...over,
});
const root1 = {
  id: "t1~turn", title: "Tidy the CRM", source: "person", startedAt: Date.UTC(2026, 11, 16, 9), endedAt: Date.UTC(2026, 11, 16, 9, 5),
  running: false, timed: true, bots: [{ id: "b1", name: "Scout" }], usageStatus: "complete", ...totals({}),
};
const day = (date: string, tokens: number) => ({
  key: `day:${date}`, label: date, turns: 2, input: tokens, output: 0, cachedInput: 0, costUsd: 0.5, barTokens: tokens,
  segments: [{ key: "model:claude/claude-sonnet-5-5", label: "claude-sonnet-5-5", turns: 2, input: tokens, output: 0, cachedInput: 0, costUsd: 0.5, barTokens: tokens }],
});

function reply(path: string): unknown {
  calls.push(path);
  if (path.startsWith("/api/usage/traces/")) return { root: root1, turns: [] };
  if (path.startsWith("/api/usage/flags")) {
    const run = (id: string, title: string, flags: unknown[], costUsd = 0.5) => ({
      id, title, threadId: id.split("~")[0], botId: "b1", botName: "Scout", source: "person", startedAt: Date.UTC(2026, 11, 16, 9), durationMs: 2_400_000,
      timed: true, tokens: 50_000, costUsd, flags,
    });
    return { from: "", to: "", count: 6, runs: [
      run("t1~turn", "Rebuild the price sheet", [{ kind: "long", durationMs: 2_400_000, medianMs: 180_000 }, { kind: "cache", cachedShare: 0.1, input: 55_000 }], 1.5),
      ...[2, 3, 4, 5].map((n) => run(`t${n}~turn`, `Run ${n}`, [{ kind: "errors", toolErrors: n, tools: 10, endedWithError: false }])),
      run("t6~turn", "Run 6", [{ kind: "errors", toolErrors: 0, tools: 4, endedWithError: true }]),
    ] };
  }
  if (path.startsWith("/api/usage/traces")) {
    const before = path.includes("from=2026-11-14");
    return before
      ? { from: "", to: "", totals: totals({ costUsd: 1, tokens: 1_250_000 }), roots: [], count: 8 }
      : { from: "", to: "", totals: totals({ errors: 2 }), roots: [root1], count: 10 };
  }
  if (path.startsWith("/api/usage/activity")) {
    const year = path.includes("from=2025-12-21");
    return year
      ? { from: "", to: "", days: [{ day: "2025-12-21", tokens: 0, costUsd: null, turns: 0 }, { day: "2026-01-01", tokens: 900, costUsd: 1, turns: 3 }, { day: "2026-12-17", tokens: 300, costUsd: 1, turns: 1 }], busiest: null, insights: [] }
      : { from: "", to: "", days: [], busiest: { weekday: 2, hour: 14 }, insights: [
        { kind: "topBot", botId: "b1", botName: "Scout", costUsd: 1.5, percent: 75 },
        { kind: "routineShare", percent: 40 },
        { kind: "cacheRate", percent: 55, before: 40 },
        { kind: "peakDay", day: "2026-12-16", tokens: 600_000, times: 2.5 },
      ] };
  }
  if (path.startsWith("/api/usage?") && path.includes("groupBy=source")) {
    return { groupBy: "source", groups: [
      { key: "source:routine", label: "routine", turns: 3, input: 600_000, output: 0, cachedInput: 0, costUsd: 1 },
      { key: "source:owner", label: "owner", turns: 1, input: 300_000, output: 0, cachedInput: 0, costUsd: 1 },
    ] };
  }
  if (path.startsWith("/api/usage?") && path.includes("groupBy=thread")) {
    const chat = (key: string, input: number, costUsd: number, named?: { ownerId: string; ownerName: string; title: string }) => ({
      key, label: "Scout", turns: 3, input, output: 0, cachedInput: 0, costUsd, ...(named ? { chat: named } : {}),
    });
    return { groupBy: "thread", groups: [
      chat("thread:t-crm", 700_000, 1.5, { ownerId: "b1", ownerName: "Scout", title: "Tidy the CRM" }),
      chat("thread:", 200_000, 0.4),
      chat("thread:gone", 100_000, 0.1),
      chat("thread:t-idle", 0, 0, { ownerId: "b1", ownerName: "Scout", title: "Nothing used" }),
    ] };
  }
  if (path.startsWith("/api/usage?") && path.includes("groupBy=day")) {
    return { groupBy: "day", groups: [day("2026-12-02", 300_000), day("2026-12-16", 600_000)], total: { turns: 4, unpriced: 0 }, budget: null, caps: null };
  }
  if (path.startsWith("/api/usage?")) {
    return { groupBy: "bot", groups: [{ key: "bot:b1", label: "Scout", turns: 4, input: 900_000, output: 0, cachedInput: 0, costUsd: 2 }] };
  }
  if (path.startsWith("/api/plan-usage/history")) {
    const window = (kind: string, resetsAt: string, peakPercent: number) => ({ provider: "claude", name: "Claude", driver: "claude", kind, resetsAt, peakPercent, seenAt: resetsAt });
    return { from: "", to: "", windows: [
      window("weekly", "2026-12-07T05:00:00.000Z", 100), window("weekly", "2026-12-14T05:00:00.000Z", 64),
      window("fiveHour", "2026-12-16T15:00:00.000Z", 100), window("fiveHour", "2026-12-17T12:00:00.000Z", 40), window("weekly", "2026-12-21T05:00:00.000Z", 30),
    ] };
  }
  if (path.startsWith("/api/plan-usage")) return { providers: [] };
  return {};
}

vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  useStore: () => ({ state: { bots: [], instances: [], me: null }, dispatch: vi.fn() }),
  api: vi.fn(async (path: string) => reply(path)),
}));
vi.mock("@/lib/live-events", () => ({ listenLiveFrames: () => () => {} }));
const openThread = vi.fn();
vi.mock("@/state/thread-navigation", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/state/thread-navigation")>()), openThread }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));
vi.mock("./UsageCaps", () => ({ UsageCapsCard: () => null }));
vi.mock("./UsageBudget", () => ({ UsageBudgetCards: () => null }));

const { SettingsLook } = await import("./SettingsPrimitives");
const { UsageSection } = await import("./UsageSection");

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(Date.UTC(2026, 11, 17, 10)));
  calls.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

async function render() {
  await act(async () => { root.render(createElement(SettingsLook.Provider, { value: true }, createElement(UsageSection))); });
  await act(async () => { await Promise.resolve(); });
}

const tab = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((button) => button.textContent === name)!;

describe("Spending in Settings", () => {
  it("opens on Overview with the totals against the same number of days before and a bar for every day", async () => {
    await render();
    expect(tab("Overview").getAttribute("aria-checked")).toBe("true");
    expect(calls).toContain("/api/usage/traces?from=2026-11-14&to=2026-11-30&offset=0&limit=50");
    const strip = host.querySelector('[data-testid="usage-totals"]')!.textContent;
    expect(strip).toContain("100% more than before");
    expect(strip).toContain("20% less than before");
    expect(strip).toContain("25% more than before");
    expect(strip).toContain("50%");
    expect(host.querySelectorAll("[data-usage-day]")).toHaveLength(17);
    expect(host.querySelector('[data-usage-day="2026-12-16"] [data-model-color]')).not.toBeNull();
    expect(host.querySelector('[data-usage-day="2026-12-03"] [data-model-color]')).toBeNull();
    expect(host.textContent).not.toContain("Tidy the CRM");
    const insights = host.querySelector('[data-testid="usage-insights"]')!.textContent;
    for (const line of ["Scout used 75% of the cost ($1.50).", "Routines started 40% of the tokens.", "55% of input came from the cache, up from 40%.",
      "Wed, Dec 16 used 2.5 times an average day.", "Busiest: Tuesday, around 2 PM."]) expect(insights).toContain(line);
    expect(host.querySelector('[data-settings-block="started-by"]')!.textContent).toContain("Routines");
    expect(host.querySelector('[data-settings-block="started-by"]')!.textContent).toContain("This computer");
    expect(calls).toContain(`/api/usage/activity?from=2025-12-21&to=2026-12-17&tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`);
    expect([...host.querySelectorAll("[data-usage-heat]")].map((cell) => cell.getAttribute("data-usage-heat"))).toEqual(["0", "4", "2"]);
  });

  it("lists the runs that need a look and opens one beside the page with why, its trace and its chat", async () => {
    await render();
    expect(calls).toContain("/api/usage/flags?from=2026-12-01&to=2026-12-17");
    const card = host.querySelector('[data-settings-block="needs-look"]')!;
    expect(card.textContent).toContain("Needs a look");
    expect(card.querySelectorAll("[data-usage-flagged]")).toHaveLength(5);
    const first = card.querySelector('[data-usage-flagged="t1~turn"]')!;
    expect([...first.querySelectorAll("[data-usage-flag]")].map((chip) => chip.textContent)).toEqual(["13.3× longer", "10% from cache"]);
    expect(card.querySelector('[data-usage-flagged="t2~turn"] [data-usage-flag="errors"]')!.textContent).toBe("2 failed");
    await act(async () => { [...card.querySelectorAll("button")].find((button) => button.textContent === "Show all 6")!.click(); });
    expect(card.querySelectorAll("[data-usage-flagged]")).toHaveLength(6);
    expect(card.querySelector('[data-usage-flagged="t6~turn"] [data-usage-flag="errors"]')!.textContent).toBe("Ended with an error");

    await act(async () => { first.querySelector("button")!.click(); });
    await act(async () => { await Promise.resolve(); });
    const sheet = document.querySelector("[data-usage-flag-sheet]")!;
    expect(sheet.getAttribute("role")).toBe("dialog");
    expect(sheet.textContent).toContain("Rebuild the price sheet");
    const reasons = [...sheet.querySelectorAll("[data-usage-flag-reason]")].map((reason) => reason.textContent);
    expect(reasons[0]).toContain("Took too long");
    expect(reasons[0]).toContain("13.3 times this bot's usual");
    expect(reasons[1]).toContain("Only 10% of its 55k prompt tokens came from the cache, under 30%.");
    expect(calls).toContain(`/api/usage/traces/${encodeURIComponent("t1~turn")}?at=${Date.UTC(2026, 11, 16, 9)}`);
    expect(sheet.querySelector('[data-testid="trace-waterfall"]')).not.toBeNull();
    await act(async () => { sheet.querySelector<HTMLButtonElement>("[data-usage-flag-chat]")!.click(); });
    expect(openThread).toHaveBeenCalledWith(expect.any(Function), { botId: "b1", threadId: "t1" }, expect.anything(), expect.any(Boolean));
    expect(document.querySelector("[data-usage-flag-sheet]")).toBeNull();
  });

  it("shows the most each weekly limit was used, a bar per week, under the plan limits", async () => {
    await render();
    expect(calls).toContain("/api/plan-usage/history?from=2026-09-18&to=2026-12-17");
    const card = host.querySelector('[data-testid="plan-history"]')!;
    expect(card.textContent).toContain("Ran out in 1 of 3 weeks");
    expect(card.textContent).toContain("The 5-hour limit ran out 1 of 2 times.");
    const weeks = [...card.querySelectorAll("[data-plan-week]")];
    expect(weeks.map((week) => week.hasAttribute("data-current"))).toEqual([false, false, true]);
    expect(weeks[1]!.textContent).toContain("64% at most");
    expect(weeks[2]!.textContent).toContain("30% so far");
  });

  it("shows where it went and the runs on Details", async () => {
    await render();
    await act(async () => { tab("Details").click(); });
    await act(async () => { await Promise.resolve(); });
    expect(tab("Details").getAttribute("aria-checked")).toBe("true");
    expect(host.textContent).toContain("Where it went");
    expect(host.textContent).toContain("Tidy the CRM");
    expect(host.querySelector("[data-usage-day]")).toBeNull();
    const chats = [...host.querySelectorAll("[data-usage-chat]")];
    expect(chats.map((chat) => chat.textContent)).toEqual([
      expect.stringContaining("Tidy the CRM"), expect.stringContaining("Private chats"), expect.stringContaining("Deleted chat"),
    ]);
    expect(chats.map((chat) => chat.querySelector("button") !== null)).toEqual([true, false, false]);
    await act(async () => { chats[0]!.querySelector("button")!.click(); });
    expect(openThread).toHaveBeenCalledWith(expect.any(Function), { botId: "b1", threadId: "t-crm" }, expect.anything(), expect.any(Boolean));
  });
});

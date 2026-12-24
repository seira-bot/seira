// @vitest-environment happy-dom
// Settings' Spending: Overview shows the totals against the days before and a bar per day; Details shows where it went and the runs.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnnoyanceCheckState, AnnoyanceQuote, AnnoyanceView } from "../../shared/usage-annoyance";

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

const failedTurn = {
  kind: "turn", id: "turn1", threadId: "t1", botId: "b1", botName: "Scout", model: "claude-sonnet-5-5", driverKind: "claude", startedAt: root1.startedAt,
  endedAt: root1.endedAt, timed: true, status: "done", costUsd: 1.5, tokens: { input: 50_000, cachedInput: 5_000, output: 1_000 }, usageStatus: "complete",
  children: [{ kind: "tool", id: "tool1", name: "Bash", icon: "terminal", startedAt: root1.startedAt, endedAt: root1.startedAt + 1000, status: "error",
    error: "exit code 1", timedBy: "seira" }],
};
let review = { on: false, writer: null as string | null };
let annoyance: AnnoyanceView | null = null;
let check: AnnoyanceCheckState = {};
let quote: AnnoyanceQuote | null = null;
let started: AnnoyanceCheckState = {};
let startFails: Error | null = null;
let quoteWait: Promise<void> | null = null;
let cause: { text: string; at: number } | null = null;
const posts: Array<{ path: string; body: unknown }> = [];
const dispatch = vi.fn();
const storeState: { bots: unknown[]; instances: unknown[]; me: null } = { bots: [], instances: [], me: null };

function reply(path: string, init?: { method?: string; body?: string }): unknown {
  calls.push(path);
  if (init?.method === "POST") posts.push({ path, body: JSON.parse(init.body ?? "null") });
  if (path === "/api/usage/review") return review;
  if (path === "/api/usage/annoyance/quote") return quoteWait ? quoteWait.then(() => ({ quote })) : { quote };
  if (path === "/api/usage/annoyance/check") { if (init?.method === "POST") { check = started; if (startFails) throw startFails; } if (init?.method === "DELETE") check = { run: { ...check.run!, running: false, ended: "stopped" } }; return check; }
  if (path.startsWith("/api/usage/annoyance")) {
    if (!annoyance) throw new Error("Only the owner can see this");
    return annoyance;
  }
  if (path.startsWith("/api/bots/")) return { bot: storeState.bots[0], task: { threadId: "t-review" } };
  if (path.startsWith("/api/usage/traces/")) return { root: root1, turns: review.on ? [failedTurn] : [] };
  if (path.startsWith("/api/usage/flags")) {
    const run = (id: string, title: string, flags: unknown[], costUsd = 0.5) => ({
      id, title, threadId: id.split("~")[0], botId: "b1", botName: "Scout", source: "person", startedAt: Date.UTC(2026, 11, 16, 9), durationMs: 2_400_000,
      timed: true, tokens: 50_000, costUsd, flags,
    });
    return { from: "", to: "", count: 6, runs: [
      { ...run("t1~turn", "Rebuild the price sheet", [{ kind: "long", durationMs: 2_400_000, medianMs: 180_000 }, { kind: "cache", cachedShare: 0.1, input: 55_000 }], 1.5), ...(cause ? { cause } : {}) },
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
  useStore: () => ({ state: storeState, dispatch }),
  api: vi.fn(async (path: string, init?: { method?: string; body?: string }) => reply(path, init)),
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
  posts.length = 0;
  dispatch.mockClear();
  review = { on: false, writer: null };
  cause = null;
  annoyance = null;
  check = {}; quote = null; started = {}; startFails = null; quoteWait = null;
  storeState.bots = [];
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
  it("shows the owner in Details how often their messages sound annoyed, as an estimate, and marks a small sample", async () => {
    annoyance = { from: "", to: "", messages: 43, annoyed: 5, judged: 0,
      bots: [{ key: "bot:b1", label: "Scout", messages: 40, annoyed: 4 }, { key: "bot:gone", label: "Old bot", messages: 3, annoyed: 1 }],
      models: [{ key: "model:claude-opus-5-5", label: "claude-opus-5-5", model: "anthropic/claude-opus-5.5", messages: 43, annoyed: 5 }] };
    await render();
    await act(async () => { tab("Details").click(); });
    const block = () => host.querySelector('[data-settings-block="annoyed"]')!;
    expect(block().textContent).toContain("Estimates come from fixed word lists");
    const rows = () => [...block().querySelectorAll("[data-setting-row]")].map((row) => row.textContent);
    expect(rows()).toEqual([expect.stringMatching(/^Scout4 of 40 messagesAbout 10%$/), expect.stringMatching(/^Old botFew messages1 of 3 messagesAbout 33%$/), expect.stringContaining("Check with AI")]);
    const by = block().querySelector("select")!;
    await act(async () => { by.value = "models"; by.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(rows()).toEqual([expect.stringContaining("claude-opus-5-5"), expect.stringContaining("Check with AI")]);
  });

  describe("the check of annoyed messages with AI", () => {
    const block = () => host.querySelector('[data-settings-block="annoyed"]')!;
    const button = (name: string, within: ParentNode = block()) => [...within.querySelectorAll("button")].find((one) => one.textContent === name);
    const dialog = () => document.querySelector('[role="alertdialog"]');
    const open = async () => {
      annoyance = { from: "", to: "", messages: 43, annoyed: 5, judged: 3, bots: [{ key: "bot:b1", label: "Scout", messages: 43, annoyed: 5 }], models: [] };
      await render();
      await act(async () => { tab("Details").click(); });
    };
    const click = async (name: string, within?: ParentNode) => { await act(async () => { button(name, within)!.click(); }); };

    it("shows what it would send, to whom and for how much, and starts only when the owner confirms", async () => {
      quote = { id: "q1", messages: 40, left: 2, provider: "jev", costUsd: 0.0123 };
      started = { run: { running: true, total: 40, done: 0, failed: 0 } };
      await open();
      expect(block().textContent).toContain("3 of 43 messages checked with AI, the rest are estimates");
      await click("Check…");
      expect(dialog()!.textContent).toContain("Send your messages to TypeSafe Jev?");
      expect(dialog()!.textContent).toContain("Messages: 40");
      expect(dialog()!.textContent).toMatch(/Estimated cost: \$0\.01/);
      expect(dialog()!.textContent).toContain("Left for another check: 2");
      await click("Cancel", dialog()!);
      expect(dialog()).toBeNull();
      expect(posts.filter((post) => post.path.endsWith("/check"))).toEqual([]);
      await click("Check…");
      await click("Send and check", dialog()!);
      expect(posts.filter((post) => post.path.endsWith("/check"))).toEqual([{ path: "/api/usage/annoyance/check", body: { quote: "q1" } }]);
      expect(dialog()).toBeNull();
      expect(block().textContent).toContain("Checking: 0 of 40");
      await click("Stop");
      expect(block().textContent).toContain("The check was stopped.");
    });

    it("says nothing was sent only when the start was refused, and shows a check that did start", async () => {
      quote = { id: "q1", messages: 40, left: 0, provider: "openrouter", host: "proxy.example.com", costUsd: null };
      await open();
      await click("Check…");
      expect(dialog()!.textContent).toContain("Send your messages to OpenRouter (proxy.example.com)?");
      startFails = Object.assign(new Error("refused"), { status: 409 });
      await click("Send and check", dialog()!);
      expect(block().textContent).toContain("nothing was sent");
      await click("Check…");
      startFails = new Error("connection lost");
      annoyance = { ...annoyance!, judged: 9 };
      const before = calls.length;
      await click("Send and check", dialog()!);
      expect(calls.slice(before).some((path) => path.startsWith("/api/usage/annoyance?")), "the check can have run: the numbers are read again").toBe(true);
      expect(block().textContent).toContain("couldn't confirm that the check started");
      expect(block().textContent).not.toContain("nothing was sent");
      await click("Check…");
      started = { run: { running: true, total: 40, done: 3, failed: 0 } };
      await click("Send and check", dialog()!);
      expect(block().textContent).toContain("Checking: 3 of 40");
      expect(block().textContent).not.toContain("couldn't confirm");
    });

    it("never offers a quote of another period than the one on the page", async () => {
      quote = { id: "q1", messages: 40, left: 0, provider: "jev", costUsd: 0.01 };
      await open();
      const period = [...host.querySelectorAll("select")].find((one) => one.selectedOptions[0]?.textContent === "This month")!;
      const pick = async (value: string) => { await act(async () => { period.value = value; period.dispatchEvent(new Event("change", { bubbles: true })); }); };
      const [first, other] = [period.value, [...period.options].find((one) => one.value !== period.value)!.value];
      await click("Check…");
      expect(dialog()).not.toBeNull();
      await pick(other);
      expect(dialog(), "a shown quote goes away").toBeNull();
      let answer = () => {};
      quoteWait = new Promise((resolve) => { answer = resolve; });
      await click("Check…");
      await pick(first);
      await act(async () => { answer(); await quoteWait; });
      expect(dialog(), "a late quote is not shown").toBeNull();
    });

    it("says when the price is not known, and names the person's own endpoint", async () => {
      quote = { id: "q1", messages: 1, left: 0, provider: "custom", host: "gateway.example.com", model: "tiny", costUsd: null };
      await open();
      await click("Check…");
      expect(dialog()!.textContent).toContain("Send your messages to gateway.example.com?");
      expect(dialog()!.textContent).toContain("Model: tiny");
      expect(dialog()!.textContent).toContain("Estimated cost: not known. gateway.example.com may charge you.");
      expect(dialog()!.textContent).not.toContain("Left for another check");
    });

    it("shows the new counts when a check ends", async () => {
      const poll = vi.spyOn(globalThis, "setInterval");
      check = { run: { running: true, total: 40, done: 39, failed: 0 } };
      await open();
      expect(block().textContent).toContain("Checking: 39 of 40");
      check = { run: { running: false, total: 40, done: 40, failed: 0 } };
      annoyance = { ...annoyance!, judged: 43 };
      await act(async () => { (poll.mock.calls.at(-1)![0] as () => void)(); await Promise.resolve(); });
      expect(block().textContent).toContain("Every message here was checked with AI");
      expect(button("Check…")).toBeUndefined();
      poll.mockRestore();
    });

    it("explains what is missing without a usable key, and says when nothing is left to check", async () => {
      check = { missing: "key" };
      await open();
      expect(block().textContent).toContain("add your own key for a decision model");
      expect(button("Check…")).toBeUndefined();
      await click("Open settings");
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "toggleAppSettings", section: "ai" }));
      act(() => root.unmount());
      root = createRoot(host);
      check = { missing: "off" };
      await open();
      expect(block().textContent).toContain("Turn on Routing and extraction");
      act(() => root.unmount());
      root = createRoot(host);
      check = {};
      await open();
      await click("Check…");
      expect(dialog()).toBeNull();
      expect(block().textContent).toContain("No message left to check");
    });
  });

  it("shows no annoyed messages to anyone but the owner", async () => {
    await render();
    await act(async () => { tab("Details").click(); });
    expect(calls.some((path) => path.startsWith("/api/usage/annoyance"))).toBe(true);
    expect(host.querySelector('[data-settings-block="annoyed"]')).toBeNull();
    expect(host.querySelector('[data-settings-block="top-chats"]')).not.toBeNull();
  });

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

  it("drafts a review of a flagged run once the owner turned run reviews on, and starts it in a new chat in Ask", async () => {
    review = { on: true, writer: null };
    cause = { text: "Each step read the whole sheet again.", at: Date.UTC(2026, 11, 16, 10) };
    storeState.bots = [{ id: "b1", name: "Scout", threadId: "t1", tasks: [] }, { id: "b2", name: "Pepper", tasks: [] }];
    await render();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-usage-flagged="t1~turn"] button')!.click(); });
    await act(async () => { await Promise.resolve(); });
    const sheet = document.querySelector("[data-usage-flag-sheet]")!;
    const written = sheet.querySelector("[data-usage-flag-cause]")!;
    expect(written.textContent).toContain("Cause");
    expect(written.textContent).toContain("Each step read the whole sheet again.");
    expect(written.textContent).toContain("Written by Scout · ");
    expect(sheet.querySelector("[data-usage-flag-chat]")!.className).not.toContain("ui-button-primary");
    await act(async () => { sheet.querySelector<HTMLButtonElement>("[data-run-review-open]")!.click(); });
    const bot = sheet.querySelector<HTMLSelectElement>("[data-run-review-bot]")!;
    const text = () => sheet.querySelector<HTMLTextAreaElement>("[data-run-review-text]")!.value;
    expect(bot.value).toBe("b1");
    expect(text()).toContain('Please review your run "Rebuild the price sheet"');
    expect(text()).toContain("- Took too long: ");
    expect(text()).toContain("Failed steps:\n- ");
    expect(text()).toContain(": exit code 1");
    expect(text()).toContain("A first review of it said:\nEach step read the whole sheet again.");
    expect(sheet.querySelector("[data-run-review-note]")!.textContent).toContain("It carries a summary of the chat the run was in.");

    await act(async () => { bot.value = "b2"; bot.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(text()).toContain('Please review the run "Rebuild the price sheet" that Scout did on');
    expect(sheet.querySelector("[data-run-review-note]")!.textContent).not.toContain("summary");
    await act(async () => { bot.value = "b1"; bot.dispatchEvent(new Event("change", { bubbles: true })); });
    const sent = text();

    await act(async () => { sheet.querySelector<HTMLButtonElement>("[data-run-review-send]")!.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(posts).toEqual([{ path: "/api/bots/b1/tasks", body: { approvalMode: "ask", title: "Review: Rebuild the price sheet", continueFrom: "t1" } }]);
    expect(dispatch).toHaveBeenCalledWith({ type: "send", botId: "b1", text: sent, threadId: "t-review" });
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

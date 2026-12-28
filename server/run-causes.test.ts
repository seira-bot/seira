import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FlaggedRun } from "../shared/usage-flags.ts";
import type { TraceNode } from "../shared/usage-trace.ts";
import type { Workflow, WorkflowBuiltIn, WorkflowInput } from "../shared/workflows.ts";
import { createRunCauses, reviewEvent, RUN_REVIEW_DAY_MAX, RUN_REVIEW_START, runCauseFacts, runReviewWorkflow, type RunCausesDeps } from "./run-causes.ts";
import { validateWorkflowInput } from "./workflows/validate.ts";

const NOW = Date.parse("2026-12-17T08:00:00Z");
const MINUTE = 60_000;
let dir = "";
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; vi.useRealTimers(); });

const flagged = (id: string, over: Partial<FlaggedRun & { routineId: string }> = {}): FlaggedRun & { routineId?: string } => ({
  id, title: "Rebuild the Q4 price sheet", threadId: "t-scout", botId: "scout", botName: "Scout", source: "person", startedAt: NOW - 30 * MINUTE,
  durationMs: 42 * MINUTE, timed: true, tokens: 900_000, costUsd: 3.2, flags: [{ kind: "heavy", tokens: 900_000, median: 120_000 }], ...over,
});

function rig(over: Partial<RunCausesDeps> = {}) {
  dir = mkdtempSync(join(tmpdir(), "seira-run-causes-"));
  let now = NOW;
  const saved = new Map<string, Workflow>();
  const workflows = {
    get: (id: string) => saved.get(id) ?? null,
    create: vi.fn((input: WorkflowInput, _creator: undefined, builtIn: WorkflowBuiltIn) => {
      const workflow: Workflow = { id: `w-${saved.size + 1}`, ...input, builtIn, createdAt: now, updatedAt: now };
      saved.set(workflow.id, workflow);
      return workflow;
    }),
    remove: vi.fn((id: string) => saved.delete(id)),
  };
  const state = { on: true, runs: [] as Array<FlaggedRun & { routineId?: string }> };
  const enqueue = vi.fn((_input: Parameters<RunCausesDeps["enqueue"]>[0]) => ({ id: "routine-run" }));
  const flaggedSince = vi.fn(async (since: number) => state.runs.filter((run) => run.startedAt >= since));
  const causes = createRunCauses({
    file: join(dir, "run-causes.json"), now: () => now, on: () => state.on, workflows: () => workflows, flaggedSince,
    failedSteps: async () => ["Bash"], botReady: (botId) => botId !== "ghost", hidesOwnSkills: (botId, own) => (own?.instanceId ?? botId) !== "grok", enqueue, ...over,
  });
  return { causes, workflows, saved, state, enqueue, flaggedSince, file: join(dir, "run-causes.json"), later: (ms: number) => { now += ms; } };
}

describe("the built-in workflow Review bot work", () => {
  it("saves only for a run review: it names the bot that did the run and posts to Spending", () => {
    const input = runReviewWorkflow();
    expect(validateWorkflowInput(input, { botName: () => undefined, builtIn: "run-review" })).toMatchObject({ ok: true });
    const plain = validateWorkflowInput(input, { botName: () => undefined });
    expect(plain.ok).toBe(false);
    expect(plain.ok ? [] : plain.problems.map((problem) => problem.code)).toEqual(expect.arrayContaining(["workflow_bot_missing", "workflow_destination"]));
  });

  it("gives the review numbers and step names, never the words of a person's message", () => {
    const event = JSON.parse(reviewEvent(flagged("root-1"), ["Bash", "mcp__sheets__read"], 2)) as { run: Record<string, unknown>; flags: { count: number; list: unknown[] }; runsLastDay: number };
    expect(event.run).toMatchObject({ id: "root-1", bot: "Scout", startedBy: "a message", minutes: 42, usage: 900_000, costUsd: 3.2, failedSteps: ["Bash", "mcp__sheets__read"] });
    expect(JSON.stringify(event)).not.toContain("Q4 price sheet");
    expect(event.flags).toEqual({ count: 1, list: [{ kind: "heavy", usage: 900_000, usualUsage: 120_000 }] });
    expect(event.runsLastDay).toBe(2);
    const routine = JSON.parse(reviewEvent(flagged("root-2", { source: "routine", title: "Morning digest" }), [], 0)) as { run: { startedBy: string } };
    expect(routine.run.startedBy).toBe('routine "Morning digest"');
  });
});

describe("run causes", () => {
  it("keeps the workflow while on, and starts it once for each run flagged after that", async () => {
    const r = rig();
    r.state.runs = [flagged("before", { startedAt: NOW - 5 * MINUTE })];
    const id = r.causes.enable();
    expect(r.saved.get(id)).toMatchObject({ name: "Review bot work", builtIn: "run-review" });
    expect(r.causes.enable(), "turning it on again keeps the same workflow").toBe(id);
    expect(statSync(r.file).mode & 0o777).toBe(0o600);
    await r.causes.check();
    expect(r.enqueue, "a run from before it was turned on").not.toHaveBeenCalled();
    r.later(10 * MINUTE);
    r.state.runs.push(flagged("root-1", { startedAt: NOW + 2 * MINUTE }), flagged("own", { startedAt: NOW + 3 * MINUTE, routineId: RUN_REVIEW_START }));
    await r.causes.check();
    await r.causes.check();
    expect(r.enqueue).toHaveBeenCalledOnce();
    const sent = r.enqueue.mock.calls[0]![0];
    expect(sent).toMatchObject({ webhookId: RUN_REVIEW_START, botId: "scout", deliveryId: "root-1", eventSource: "run", workflowId: id, runOn: "seira" });
    expect(JSON.parse(sent.workflowInput)).toMatchObject({ run: { id: "root-1", failedSteps: ["Bash"] }, runsLastDay: 0 });
    expect(r.flaggedSince).toHaveBeenLastCalledWith(NOW);
  });

  it("stops at the daily limit whatever the workflow's rules say, and starts nothing while off", async () => {
    const r = rig();
    r.causes.enable();
    r.later(MINUTE);
    r.state.runs = Array.from({ length: RUN_REVIEW_DAY_MAX + 5 }, (_, i) => flagged(`root-${i}`, { startedAt: NOW + i }));
    r.state.on = false;
    await r.causes.check();
    expect(r.enqueue).not.toHaveBeenCalled();
    r.state.on = true;
    await r.causes.check();
    expect(r.enqueue).toHaveBeenCalledTimes(RUN_REVIEW_DAY_MAX);
    expect(JSON.parse(r.enqueue.mock.calls.at(-1)![0].workflowInput).runsLastDay).toBe(RUN_REVIEW_DAY_MAX - 1);
    r.later(25 * 60 * MINUTE);
    r.state.runs.push(flagged("next-day", { startedAt: NOW + 24 * 60 * MINUTE }));
    await r.causes.check();
    expect(r.enqueue.mock.calls.at(-1)![0].deliveryId, "the next day starts again").toBe("next-day");
  });

  it("starts no review its bot's AI would refuse, and leaves the day's number to the others, until the step has an AI of its own", async () => {
    const r = rig(), ids = () => r.enqueue.mock.calls.map(([input]) => input.deliveryId);
    const workflow = r.saved.get(r.causes.enable())!;
    r.later(MINUTE);
    r.state.runs = [...Array.from({ length: RUN_REVIEW_DAY_MAX }, (_, n) => flagged(`grok-${n}`, { botId: "grok", startedAt: NOW + n })), flagged("scout-1", { startedAt: NOW + 100 })];
    await r.causes.check();
    expect(ids()).toEqual(["scout-1"]);
    r.saved.set(workflow.id, { ...workflow, steps: workflow.steps.map((step) => step.kind === "bot" ? { ...step, modelSelection: { instanceId: "claude", model: "opus" } } : step) });
    await r.causes.check();
    expect(ids()).toHaveLength(RUN_REVIEW_DAY_MAX);
    expect(ids()).toContain("grok-0");
  });

  it("skips a hidden bot and keeps going when one start fails", async () => {
    const r = rig();
    r.causes.enable();
    r.later(MINUTE);
    r.state.runs = [flagged("hidden", { botId: "ghost" }), flagged("bad", { startedAt: NOW + 1 }), flagged("good", { startedAt: NOW + 2 })];
    r.enqueue.mockImplementationOnce(() => { throw new Error("capped"); });
    await r.causes.check();
    expect(r.enqueue.mock.calls.map(([input]) => input.deliveryId)).toEqual(["bad", "good"]);
  });

  it("keeps the review's text as the cause of the run its event names, and removes the workflow when off", () => {
    const r = rig();
    r.causes.enable();
    const event = reviewEvent(flagged("root-1"), [], 0);
    expect(r.causes.note({ botId: "scout", eventSource: "run" }, event, "  The prompt pulled the whole sheet.  ")).toBe("root-1");
    expect(r.causes.causeOf("root-1")).toEqual({ text: "The prompt pulled the whole sheet.", botId: "scout", at: NOW });
    expect(() => r.causes.note({ botId: "scout", eventSource: "app" }, event, "x")).toThrow(/needs a look/);
    expect(() => r.causes.note({ botId: "scout", eventSource: "run" }, "not json", "x")).toThrow(/needs a look/);
    r.causes.disable();
    expect(r.workflows.remove).toHaveBeenCalledOnce();
    expect(r.causes.workflowId()).toBeNull();
    expect(JSON.parse(readFileSync(r.file, "utf8")).notes["root-1"].text, "the causes written stay").toBe("The prompt pulled the whole sheet.");
  });

  it("checks a minute after the last finished turn, once for a burst", async () => {
    vi.useFakeTimers();
    const r = rig();
    r.causes.enable();
    r.causes.noteTurn();
    r.causes.noteTurn();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(r.flaggedSince).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(r.flaggedSince).toHaveBeenCalledOnce();
    r.causes.close();
  });
});

describe("run cause facts", () => {
  it("read the ledger first, then name each failed tool once", async () => {
    const order: string[] = [];
    const tool = (name: string, status: "ok" | "error"): TraceNode => ({ kind: "tool", id: name + status, name, icon: "tool", startedAt: 0, status } as unknown as TraceNode);
    const facts = runCauseFacts({
      flaggedSince: async () => { order.push("flagged"); return []; },
      detail: async () => ({ turns: [{ kind: "turn", children: [tool("Bash", "error"), tool("Read", "ok"), { kind: "group", children: [tool("Bash", "error"), tool("WebFetch", "error")] }] }] }) as never,
    }, async () => { order.push("flush"); });
    await facts.flaggedSince(0);
    expect(order).toEqual(["flush", "flagged"]);
    expect(await facts.failedSteps(flagged("root-1"))).toEqual(["Bash", "WebFetch"]);
  });
});

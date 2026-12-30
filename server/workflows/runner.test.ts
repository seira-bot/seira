import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WORKFLOW_RUN_BOT, type Workflow, type WorkflowFrame, type WorkflowRun, type WorkflowStep } from "../../shared/workflows.ts";
import { simulateWorkflow } from "../../shared/workflow-rules.ts";
import { WORKFLOW_DELIVERY_WAIT } from "./rest-text.ts";
import { RoutineManager, type Routine, type RoutineRun } from "../routines.ts";
import { BUSY_MAX_MS, BUSY_POLL_MS, STEP_ATTEMPTS, createWorkflowRunner, workflowRunFrame, type StepThreadOptions, type StepTurn, type WorkflowRunState, type WorkflowRunner } from "./runner.ts";
import { workflowCopy } from "./routine-link.ts";
import { reviewEvent, runReviewWorkflow } from "../run-causes.ts";
import { openWorkflowStore, type WorkflowStore } from "./store.ts";

const MINUTE = 60_000;
const at = { x: 0, y: 0 };
const names: Record<string, string> = { ana: "Ana", ben: "Ben" };
const botName = (id: string) => names[id];

const bot = (id: string, botId: string, instruction: string): WorkflowStep => ({ id, kind: "bot", botId, instruction, position: at });
const link = (from: string, to: string, branch?: "yes" | "no") => ({ id: `${from}-${to}`, from, to, ...(branch ? { branch } : {}) });
const flow = (steps: WorkflowStep[], connections: Workflow["connections"]): Workflow => ({ id: "w1", name: "Morning", createdAt: 1, updatedAt: 1, steps, connections });
const chain = () => flow(
  [bot("a", "ana", "Collect the news"), bot("b", "ben", "Write the digest"), { id: "p", kind: "post", position: at }],
  [link("a", "b"), link("b", "p")],
);

const dirs: string[] = [];
const stores: WorkflowStore[] = [];
const runners: WorkflowRunner[] = [];
afterEach(() => {
  for (const runner of runners.splice(0)) runner.close();
  for (const store of stores.splice(0)) try { store.close(); } catch { /* closed by the test */ }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function clock(start = Date.parse("2026-11-16T08:00:00Z")) {
  let now = start;
  const timers: Array<{ at: number; fire: () => void; off: boolean }> = [];
  return {
    now: () => now,
    setTimer(when: number, fire: () => void) {
      const timer = { at: when, fire, off: false };
      timers.push(timer);
      return () => { timer.off = true; };
    },
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = timers.filter((timer) => !timer.off && timer.at <= target).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.off = true;
        now = Math.max(now, due.at);
        due.fire();
      }
      now = target;
    },
  };
}

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "wfr-"));
  dirs.push(dir);
  const store = openWorkflowStore(dir);
  stores.push(store);
  const time = clock();
  const botStates: Record<string, "ready" | "busy" | "missing"> = { ana: "ready", ben: "ready" };
  const turns: StepTurn[] = [];
  const states: Array<[WorkflowRunState, string | undefined]> = [];
  const stopped: Array<[string, string]> = [];
  const taken: Array<[string, string]> = [];
  const unreadable = new Set<string>();
  const posts: Array<{ stepId: string; text: string; from?: string; written: (id?: string) => void }> = [];
  const boardTodo = vi.fn((_run: RoutineRun, key: string, _text: string) => "task-" + key);
  const spending = vi.fn((_run: RoutineRun, _event: string | undefined, _text: string) => "root-1");
  const frames: WorkflowFrame[] = [];
  const routineRuns = new Map<string, RoutineRun>();
  const threads = { open: true };
  const threadCalls: Array<{ botId: string; options: StepThreadOptions }> = [];
  const bound: Array<{ threadId: string; access?: string }> = [];
  const briefed: string[] = [];
  const routineList: Routine[] = [];
  const routineRun = (id = "run-1", over: Partial<RoutineRun> = {}): RoutineRun => {
    const row = { id, routineId: "r-1", routineName: "Morning", botId: "ana", target: "bot", status: "running", manual: false, runOn: "seira", workflowId: "w1", threadId: "t-ana", ...over } as RoutineRun;
    routineRuns.set(id, row);
    return row;
  };
  const make = (): WorkflowRunner => {
    const runner = createWorkflowRunner({
      now: time.now,
      setTimer: time.setTimer,
      store,
      botName,
      botState: (botId) => botStates[botId] ?? "missing",
      threadFor: (_run, botId, options) => {
        threadCalls.push({ botId, options });
        return threads.open ? options.reuse ?? (options.own ? `t-${botId}-own${threadCalls.length}` : `t-${botId}`) : null;
      },
      bindThread: (_run, threadId, access) => { bound.push({ threadId, ...(access ? { access } : {}) }); },
      brief: (_run, threadId) => { briefed.push(threadId); },
      startTurn: (turn) => { turns.push(turn); },
      stopTurn: async (botId, threadId) => { stopped.push([botId, threadId]); },
      boardTodo,
      spendingNote: spending,
      takesFrom: (from, threadId) => { taken.push([from, threadId]); },
      reportReader: (_botId, threadId) => ({ mayRead: (run) => !unreadable.has(run.id), carried: (run) => { taken.push([run.id, threadId]); } }),
      post: (_run, stepId, text, written, from) => { posts.push({ stepId, text, ...(from ? { from } : {}), written: (id = "receipt") => written(id) }); },
      runState: (runId, state, detail) => { states.push([state, detail]); return routineRuns.get(runId) ?? null; },
      routineRun: (runId) => routineRuns.get(runId) ?? null,
      routines: () => routineList,
      runs: () => [...routineRuns.values()],
      emit: (frame) => frames.push(frame),
    });
    runners.push(runner);
    return runner;
  };
  const self = {
    store, time, botStates, turns, states, stopped, posts, taken, unreadable, boardTodo, spending, frames, routineRuns, threads, routineRun, threadCalls, bound, briefed, routineList,
    runner: make(),
    restart() { self.runner.close(); self.runner = make(); return self.runner; },
    async begin(workflow = chain(), id = "run-1") {
      store.putWorkflow(workflow);
      const errors: string[] = [];
      await self.runner.start(routineRun(id), "t-ana", (message) => errors.push(message));
      return errors;
    },
    run: (id = "run-1") => store.run(id)!,
    step: (stepId: string, id = "run-1") => store.run(id)!.stepRuns.find((candidate) => candidate.stepId === stepId),
    last: () => turns.at(-1)!,
    reply(text: string) { self.last().settle({ ok: true, text }); },
  };
  return self;
}

describe("the built-in run review", () => {
  const review = (): Workflow => ({ ...runReviewWorkflow(), id: "w1", builtIn: "run-review", createdAt: 1, updatedAt: 1 });
  const flagged = { id: "root-1", title: "Price sheet", threadId: "t-old", botId: "ben", botName: "Ben", source: "person" as const, startedAt: 1, durationMs: 1, timed: false, tokens: 9, costUsd: null, flags: [{ kind: "context" as const, share: 0.9 }] };
  const fromRun = (runsLastDay: number): Partial<RoutineRun> => {
    const event = reviewEvent(flagged, ["Bash"], runsLastDay);
    return { routineId: "run-review", routineName: "Review bot work", triggerSource: "webhook", webhookId: "run-review", eventSource: "run", access: "read-and-draft", prompt: event, workflowInput: event, botId: "ben", threadId: "t-ben" };
  };

  it("runs on the bot that did the run, reads and drafts only, and keeps its text as the run's cause", async () => {
    const r = rig();
    r.store.putWorkflow(review());
    const errors: string[] = [];
    await r.runner.start(r.routineRun("run-1", fromRun(0)), "t-ben", (message) => errors.push(message));
    expect(errors).toEqual([]);
    expect(r.run().start).toEqual({ kind: "run", id: "run-review" });
    expect(r.run().graph.steps.some((step) => (step.kind === "bot" || step.kind === "input") && step.botId === WORKFLOW_RUN_BOT)).toBe(false);
    expect(r.last()).toMatchObject({ botId: "ben", stepId: "review", access: "read-and-draft" });
    expect(r.last().prompt).toContain("most likely cause");
    r.reply("The prompt pulled the whole sheet each time.");
    expect(r.spending).toHaveBeenCalledWith(expect.objectContaining({ id: "run-1" }), fromRun(0).workflowInput, "The prompt pulled the whole sheet each time.");
    expect(r.run().status).toBe("completed");
  });

  it("stops at its own daily rule without a turn", async () => {
    const r = rig();
    r.store.putWorkflow(review());
    await r.runner.start(r.routineRun("run-1", fromRun(5)), "t-ben", () => {});
    expect(r.turns).toEqual([]);
    expect(r.step("daily")?.answer).toBe("no");
  });

  it("does not start from anything but a finished run", async () => {
    const r = rig();
    r.store.putWorkflow(review());
    const errors: string[] = [];
    await r.runner.start(r.routineRun("run-1", { ...fromRun(0), eventSource: "app" }), "t-ben", (message) => errors.push(message));
    expect(errors).toEqual(["Only a finished run that needs a look can start this workflow."]);
    expect(r.turns).toEqual([]);
  });

  it("keeps an AI check the owner adds read-and-draft too", async () => {
    const r = rig();
    const edited: Workflow = {
      ...review(),
      steps: [...review().steps.filter((step) => step.id === "run" || step.id === "spending"), { id: "worth", kind: "check", question: "Is it worth a look?", position: at }],
      connections: [link("run", "worth"), link("worth", "spending", "yes")],
    };
    r.store.putWorkflow(edited);
    await r.runner.start(r.routineRun("run-1", fromRun(0)), "t-ben", () => {});
    expect(r.last()).toMatchObject({ botId: "ben", stepId: "worth", access: "read-and-draft" });
  });

  it("does not start a run review that posts anywhere but Spending", async () => {
    const r = rig();
    const edited: Workflow = {
      ...review(),
      steps: [...review().steps.filter((step) => step.id !== "spending"), { id: "board", kind: "post", destination: "board", text: "Look at this run", position: at }],
      connections: [...review().connections.filter((connection) => connection.to !== "spending"), link("review", "board")],
    };
    r.store.putWorkflow(edited);
    const errors: string[] = [];
    await r.runner.start(r.routineRun("run-1", fromRun(0)), "t-ben", (message) => errors.push(message));
    expect(errors).toEqual(["A run review posts only to Spending."]);
    expect(r.turns).toEqual([]);
    expect(r.boardTodo).not.toHaveBeenCalled();
  });

  it("does not start a finished run's review that may do more than read and draft", async () => {
    const r = rig();
    r.store.putWorkflow(review());
    const errors: string[] = [];
    const { access: _access, ...open } = fromRun(0);
    await r.runner.start(r.routineRun("run-1", open), "t-ben", (message) => errors.push(message));
    expect(errors).toEqual(["A run review reads and drafts only."]);
    expect(r.turns).toEqual([]);
  });

  it("refuses a post to Spending from a run that another start fired", async () => {
    const r = rig();
    r.store.putWorkflow(flow([bot("a", "ana", "Sum it up"), { id: "s", kind: "post", destination: "spending", position: at }], [link("a", "s")]));
    await r.runner.start(r.routineRun("run-1"), "t-ana", () => {});
    r.reply("Done.");
    expect(r.spending).not.toHaveBeenCalled();
    expect(r.step("s")).toMatchObject({ status: "failed" });
  });
});

describe("a workflow run fired by an event", () => {
  const eventRun = (over: Partial<RoutineRun> = {}) => ({
    routineId: "hook-1", routineName: "Order hook", triggerSource: "webhook" as const, webhookId: "hook-1", manual: false,
    prompt: "EVENT-TEXT order 42 paid", ...over,
  });
  const twoSteps = () => flow([bot("a", "ana", "Check the order"), bot("b", "ben", "Write the thanks")], [link("a", "b")]);

  it("runs a two-step workflow from a webhook event", async () => {
    const r = rig();
    r.store.putWorkflow(twoSteps());
    await r.runner.start(r.routineRun("run-1", eventRun()), "t-ana", () => {});
    expect(r.last()).toMatchObject({ botId: "ana", stepId: "a" });
    expect(r.last().prompt).toContain("Check the order");
    expect(r.last().prompt).toContain('<previous-step from="event">');
    expect(r.last().prompt).toContain("EVENT-TEXT order 42 paid");
    r.reply("order is fine");
    expect(r.last()).toMatchObject({ botId: "ben", stepId: "b" });
    expect(r.last().prompt).toContain('<previous-step from="Ana">');
    expect(r.last().prompt).not.toContain("EVENT-TEXT");
    r.reply("thanks sent");
    expect(r.run().status).toBe("completed");
  });

  it("treats the event, previous result and AI question as data but passes the stored command of the next bot", async () => {
    const r = rig();
    r.store.putWorkflow(flow(
      [bot("a", "ana", "Collect"), { id: "c", kind: "check", question: "/standup?", position: at }, bot("b", "ben", "/standup summarize")],
      [link("a", "c"), link("c", "b", "yes")],
    ));
    await r.runner.start(r.routineRun("run-1", eventRun({ prompt: "/standup event" })), "t-ana", () => {});
    expect(r.last().prompt).toContain("/standup event");
    expect(r.last().automationCommand).toBeUndefined();
    r.reply("/standup former step");
    expect(r.last().prompt).toContain("/standup former step");
    expect(r.last().prompt).toContain("/standup?");
    expect(r.last().automationCommand).toBeUndefined();
    r.reply("yes");
    expect(r.last().automationCommand).toEqual({ stepId: "b", instruction: "/standup summarize", offset: 0 });
  });

  it("runs a two-step workflow from an app event", async () => {
    const r = rig();
    r.store.putWorkflow(twoSteps());
    await r.runner.start(r.routineRun("run-1", eventRun({ eventSource: "app", prompt: "APP-EVENT mail from Ada" })), "t-ana", () => {});
    expect(r.last().prompt).toContain("APP-EVENT mail from Ada");
    r.reply("read");
    r.reply("answered");
    expect(r.run().status).toBe("completed");
    expect(r.run().event).toBe("APP-EVENT mail from Ada");
  });

  it("the first step gets the whole event text", async () => {
    const r = rig();
    r.store.putWorkflow(twoSteps());
    const text = `EVENT-START ${"x".repeat(30_000)} EVENT-END`;
    await r.runner.start(r.routineRun("run-1", eventRun({ prompt: text })), "t-ana", () => {});
    expect(r.run().event).toBe(text);
    expect(r.last().prompt).toContain("EVENT-END");
  });

  it("records which start fired", async () => {
    const hook = rig();
    hook.store.putWorkflow(twoSteps());
    await hook.runner.start(hook.routineRun("run-1", eventRun()), "t-ana", () => {});
    expect(hook.run().start).toEqual({ kind: "webhook", id: "hook-1" });

    const app = rig();
    app.store.putWorkflow(twoSteps());
    await app.runner.start(app.routineRun("run-1", eventRun({ routineId: "app-1", webhookId: "app-1", eventSource: "app" })), "t-ana", () => {});
    expect(app.run().start).toEqual({ kind: "app", id: "app-1" });

    const routine = rig();
    await routine.begin();
    expect(routine.run().start).toEqual({ kind: "schedule", id: "r-1" });
    expect(routine.run().event).toBeUndefined();

    const manual = rig();
    manual.store.putWorkflow(twoSteps());
    await manual.runner.start(manual.routineRun("run-1", { manual: true, triggerSource: "manual" }), "t-ana", () => {});
    expect(manual.run().start).toEqual({ kind: "manual", id: "r-1" });
  });
});

describe("a workflow run through its steps", () => {
  it("runs the bots one after another, hands each output on, posts the last one and completes", async () => {
    const r = rig();
    expect(await r.begin()).toEqual([]);
    expect(r.turns).toHaveLength(1);
    expect(r.last()).toMatchObject({ botId: "ana", threadId: "t-ana", stepId: "a", continuesRun: false });
    expect(r.last().prompt).toContain("Collect the news");
    expect(r.states.at(-1)).toEqual(["working", undefined]);

    r.reply("news");
    expect(r.last()).toMatchObject({ botId: "ben", threadId: "t-ben", stepId: "b", continuesRun: true });
    expect(r.last().prompt).toContain('<previous-step from="Ana">');
    expect(r.last().prompt).toContain("news");
    expect(r.run().threads).toEqual({ ana: "t-ana", ben: "t-ben" });

    r.reply("digest");
    expect(r.posts).toMatchObject([{ stepId: "p", text: "digest" }]);
    expect(r.run().status).toBe("active");
    r.posts[0]!.written();
    expect(r.run().status).toBe("completed");
    expect(r.states.at(-1)).toEqual(["completed", "digest"]);
    expect(r.run().stepRuns.map((step) => [step.stepId, step.status])).toEqual([["a", "done"], ["b", "done"], ["p", "done"]]);
  });

  it("sends each change to the screen, without the graph", async () => {
    const r = rig();
    await r.begin();
    r.reply("news");
    const frame = r.frames.at(-1)!;
    expect(frame.kind).toBe("workflow.run");
    expect(JSON.stringify(frame)).not.toContain('"graph"');
    expect(workflowRunFrame({ ...r.run(), stepRuns: [{ stepId: "a", status: "done", output: "x".repeat(20_000) }] }).run.stepRuns[0]).toMatchObject({ outputClipped: true });
  });

  it("refuses to start for a workflow that is gone, one that cannot run, and a run that already ended", async () => {
    const r = rig();
    const errors: string[] = [];
    await r.runner.start(r.routineRun("run-x"), "t-ana", (message) => errors.push(message));
    expect(errors).toEqual(["This routine's workflow is gone"]);
    r.store.putWorkflow(flow([{ id: "p", kind: "post", position: at }], []));
    await r.runner.start(r.routineRun("run-y"), "t-ana", (message) => errors.push(message));
    expect(errors[1]).toBe("A workflow starts with an input or a bot step.");
    await r.begin();
    r.reply("news"); r.reply("digest"); r.posts[0]!.written();
    await r.runner.start(r.routineRun("run-1"), "t-ana", (message) => errors.push(message));
    expect(errors[2]).toBe("This workflow run already ended.");
  });

  it("fails a step whose bot is gone, or whose chat will not open, and marks the later steps not run", async () => {
    const r = rig();
    r.botStates.ben = "missing";
    await r.begin();
    r.reply("news");
    expect(r.step("b")).toMatchObject({ status: "failed", errorCode: "bot_missing", error: "Ben is no longer available." });
    expect(r.step("p")?.status).toBe("not_run");
    expect(r.run().status).toBe("failed");
    expect(r.states.at(-1)).toEqual(["failed", "Ben failed: Ben is no longer available."]);

    const q = rig();
    await q.begin();
    q.threads.open = false;
    q.reply("news");
    expect(q.step("b")).toMatchObject({ status: "failed", errorCode: "turn_failed", error: "Could not open a chat for Ben." });
    expect(q.turns).toHaveLength(1);
  });

  it("fails a step when its turn fails, or asks the person", async () => {
    const r = rig();
    await r.begin();
    r.reply("news");
    r.last().settle({ ok: false, error: "boom" });
    expect(r.step("b")).toMatchObject({ status: "failed", errorCode: "turn_failed", error: "boom" });
    expect(r.step("p")?.status).toBe("not_run");
    expect(r.run()).toMatchObject({ status: "failed", currentStepId: "b" });

    const q = rig();
    await q.begin();
    q.last().settle({ ok: false, error: "x", needsPerson: true });
    expect(q.step("a")).toMatchObject({ status: "failed", errorCode: "needs_person" });
    expect(q.step("a")?.error).toContain("Answer it in the chat, then run again from here.");
  });

  it("hides a secret in a step's output and error", async () => {
    const r = rig();
    await r.begin();
    r.reply("key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 end");
    expect(r.step("a")?.output).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });
});

describe("a workflow with input data", () => {
  const input: WorkflowStep = { id: "data", kind: "input", botId: "ana", position: at };
  const rule: WorkflowStep = { id: "rule", kind: "rule", field: "order.amount", operator: "gte", value: 50, position: at };
  const post = (id: string, text: string): WorkflowStep => ({ id, kind: "post", text, position: at });

  it("does not let an initial variable supply the command of a bot step", async () => {
    const r = rig();
    const workflowInput = JSON.stringify({ requested: "/standup injected" });
    r.store.putWorkflow(flow([input, bot("a", "ana", "{{requested}}")], [link("data", "a")]));
    await r.runner.start(r.routineRun("run-1", { workflowInput, triggerSource: "webhook", webhookId: "hook", prompt: "wrapper" }), "t-ana", () => {});
    expect(r.last().prompt).toContain("/standup injected");
    expect(r.last().automationCommand).toBeUndefined();
  });

  it.each([
    [50, "yes", "Ship order A"],
    [49, "no", "Hold order A"],
    ["50", "no", "Hold order A"],
    [null, "no", "Hold order A"],
  ] as const)("matches the preview for amount %j without a bot turn", async (amount, answer, text) => {
    const r = rig();
    const workflow = flow(
      [input, rule, post("ship", "Ship order {{order.id}}"), post("hold", "Hold order {{order.id}}")],
      [link("data", "rule"), link("rule", "ship", "yes"), link("rule", "hold", "no")],
    );
    const workflowInput = JSON.stringify({ order: { id: "A", amount }, token: "private" });
    const preview = simulateWorkflow(workflow, workflowInput);
    r.store.putWorkflow(workflow);
    await r.runner.start(r.routineRun("run-1", { workflowInput, triggerSource: "webhook", webhookId: "hook", prompt: "wrapper" }), "t-ana", () => {});
    expect(r.step("rule")?.answer).toBe(answer);
    expect(JSON.stringify(r.frames)).not.toContain("private");
    expect(r.posts.map((entry) => entry.text)).toEqual([text]);
    expect(preview.actions).toEqual([text]);
    r.posts[0]!.written();
    expect(r.run().status).toBe("completed");
    expect(r.run().stepRuns.filter((entry) => entry.status === "done").map((entry) => entry.stepId)).toEqual(preview.path);
    expect(r.turns).toHaveLength(0);
  });

  it("never posts input data on a branch with no action, even for a webhook that posts bot results", async () => {
    const r = rig();
    const workflow = flow([input, rule], [link("data", "rule")]);
    const workflowInput = JSON.stringify({ order: { amount: 99 } });
    r.store.putWorkflow(workflow);
    await r.runner.start(r.routineRun("run-1", {
      workflowInput, triggerSource: "webhook", webhookId: "hook", postsResult: true,
    }), "t-ana", () => {});
    expect(simulateWorkflow(workflow, workflowInput).actions).toEqual([]);
    expect(r.posts).toEqual([]);
    expect(r.turns).toEqual([]);
    expect(r.run().status).toBe("completed");
  });

  it("limits pending deliveries and resumes only the missing items in order", async () => {
    const r = rig();
    const list = { id: "batch", kind: "post", text: "Send {{id}}", each: "rows", position: at } as const;
    const workflow = flow([input, list, post("join", "Done")], [link("data", "batch"), link("batch", "join")]);
    const workflowInput = JSON.stringify({ rows: [1, 2, 3, 4, 5].map((id) => ({ id })) });
    r.store.putWorkflow(workflow);
    await r.runner.start(r.routineRun("run-1", { workflowInput }), "t-ana", () => {});
    expect(r.posts.map((item) => item.text)).toEqual(["Send 1", "Send 2", "Send 3", "Send 4"]);
    r.posts[2]!.written("three");
    expect(r.posts[4]?.text).toBe("Send 5");
    r.restart().recover();
    expect(r.posts.slice(5).map((item) => item.stepId)).toEqual(["batch[0]", "batch[1]", "batch[3]", "batch[4]"]);
    for (const item of r.posts.slice(5).reverse()) item.written(item.stepId);
    expect(r.posts.at(-1)?.stepId).toBe("join");
    expect(r.step("batch")?.itemReceipts?.["2"]).toBe("three");
    expect(JSON.parse(r.step("batch")!.output!)).toEqual(simulateWorkflow(workflow, workflowInput).actions.slice(0, -1));
    r.posts.at(-1)!.written();
    expect(r.run().status).toBe("completed");
    expect(r.turns).toHaveLength(0);
  });

  it.each(["same", "message", "target"])("retries a failed batch with the %s settings", async (change) => {
    const r = rig();
    const list = { id: "batch", kind: "post", text: "Send {{id}}", each: "rows", position: at } as const;
    const workflow = flow([input, list], [link("data", "batch")]);
    const workflowInput = JSON.stringify({ rows: [{ id: 1 }, { id: 2 }] });
    r.store.putWorkflow(workflow);
    await r.runner.start(r.routineRun("run-1", { workflowInput }), "t-ana", () => {});
    r.posts[0]!.written("one");
    r.posts[1]!.written("");
    expect(r.run().status).toBe("failed");
    const retry = r.routineRun("run-2", change === "target" ? { resultsThreadId: "other" } : {});
    const graph = change === "message" ? flow([input, { ...list, text: "New {{id}}" }], workflow.connections) : workflow;
    r.runner.prepareFrom(retry, r.run(), "batch", graph);
    await r.runner.start(retry, "t-ana", () => {});
    const pending = r.posts.slice(2);
    expect(pending.map((p) => p.text)).toEqual(change === "same" ? ["Send 2"] : change === "message" ? ["New 1", "New 2"] : ["Send 1", "Send 2"]);
    for (const item of pending) item.written(item.stepId);
    expect(r.run("run-2").status).toBe("completed");
    if (change === "same") expect(r.step("batch", "run-2")?.itemReceipts).toEqual({ "0": "one", "1": "batch[1]" });
  });

  it("finishes an empty list without posting and rejects a list with a missing title before dispatch", async () => {
    for (const rows of [[], [{ id: 1 }, {}]]) {
      const r = rig();
      const list = { id: "batch", kind: "post", text: "{{id}}", each: "rows", position: at } as const;
      r.store.putWorkflow(flow([input, list], [link("data", "batch")]));
      await r.runner.start(r.routineRun("run-1", { workflowInput: JSON.stringify({ rows }) }), "t-ana", () => {});
      expect(r.run().status).toBe(rows.length ? "failed" : "completed");
      expect(r.posts).toHaveLength(0);
    }
  });

  it("keeps a receipt for a Board task and refuses it with read and draft access", async () => {
    const r = rig();
    const item = { id: "create", kind: "post", destination: "board", text: "Call {{name}}", position: at } as const;
    r.store.putWorkflow(flow([input, item], [link("data", "create")]));
    const workflowInput = '{"name":"Sam"}';
    await r.runner.start(r.routineRun("run-1", { workflowInput }), "t-ana", () => {});
    expect(r.boardTodo).toHaveBeenCalledWith(expect.objectContaining({ id: "run-1" }), "create", "Call Sam");
    expect(r.step("create")?.postedMessageId).toBe("task-create");
    expect(r.run().status).toBe("completed");
    await r.runner.start(r.routineRun("run-2", { workflowInput, access: "read-and-draft" }), "t-ana", () => {});
    expect(r.step("create", "run-2")?.errorCode).toBe("delivery_failed");
    expect(r.boardTodo).toHaveBeenCalledTimes(1);
    expect(r.posts).toHaveLength(0);
    expect(r.turns).toHaveLength(0);
  });

  it("starts its first bot turn only at the AI check", async () => {
    const r = rig();
    r.store.putWorkflow(flow(
      [input, { id: "check", kind: "check", question: "Important?", position: at }, post("alert", "{{ $ }}")],
      [link("data", "check"), link("check", "alert", "yes")],
    ));
    await r.runner.start(r.routineRun("run-1", { workflowInput: "Order A" }), "t-ana", () => {});
    expect(r.turns).toHaveLength(1);
    expect(r.last()).toMatchObject({ stepId: "check", botId: "ana", continuesRun: false });
    expect(r.last().prompt).toContain("Order A");
    r.reply("yes");
    expect(r.posts[0]?.text).toBe("Order A");
    r.posts[0]!.written();
    expect(r.run().status).toBe("completed");
  });

  it("rejects an oversized input before it can send the wrong message", async () => {
    const r = rig();
    r.store.putWorkflow(flow([input, post("alert", "Alert")], [link("data", "alert")]));
    const errors: string[] = [];
    await r.runner.start(r.routineRun("run-1", { workflowInput: "x".repeat(20_001) }), "t-ana", (error) => errors.push(error));
    expect(errors[0]).toContain("too long");
    expect(r.posts).toHaveLength(0);
    expect(r.store.run("run-1")).toBeNull();
  });

  it.each(["{{missing}}", "{{ $ }}{{ $ }}"])("does not send an empty or oversized message from %s", async (template) => {
    const r = rig();
    r.store.putWorkflow(flow([input, post("alert", template)], [link("data", "alert")]));
    await r.runner.start(r.routineRun("run-1", { workflowInput: "x".repeat(10_001) }), "t-ana", () => {});
    expect(r.run().status).toBe("failed");
    expect(r.posts).toHaveLength(0);
  });
});

describe("an AI check", () => {
  const branching = () => flow(
    [bot("a", "ana", "Collect"), { id: "c", kind: "check", question: "Is there news?", position: at }, bot("y", "ben", "Yes path"), bot("n", "ana", "No path")],
    [link("a", "c"), link("c", "y", "yes"), link("c", "n", "no")],
  );

  it("asks the bot of the last bot step, takes the yes branch and skips the other", async () => {
    const r = rig();
    await r.begin(branching());
    r.reply("news");
    expect(r.last()).toMatchObject({ botId: "ana", stepId: "c", continuesRun: true });
    expect(r.last().prompt).toContain("Is there news?");
    expect(r.last().prompt).toContain("news");
    r.reply("Yes.");
    expect(r.last()).toMatchObject({ botId: "ben", stepId: "y" });
    expect(r.last().prompt).toContain('<previous-step from="AI check">');
    expect(r.step("c")).toMatchObject({ status: "done", answer: "yes" });
    expect(r.step("n")?.status).toBe("skipped");
    r.reply("done");
    expect(r.run().status).toBe("completed");
    expect(r.step("n")?.status).toBe("skipped");
  });

  it("takes the no branch", async () => {
    const r = rig();
    await r.begin(branching());
    r.reply("news");
    r.reply("no");
    expect(r.last()).toMatchObject({ botId: "ana", stepId: "n" });
    expect(r.step("y")?.status).toBe("skipped");
    expect(r.step("c")?.answer).toBe("no");
  });

  it.each([
    ["yes", false, "y", "n"], ["no", false, "n", "y"],
    ["yes", true, "y", "n"], ["no", true, "n", "y"],
  ] as const)("uses the saved %s decision after restart with reversed connections = %s", async (answer, reverse, kept, skipped) => {
    const r = rig();
    const graph = branching();
    if (reverse) graph.connections.reverse();
    const saved: WorkflowRun[] = [];
    const put = r.store.putRun;
    vi.spyOn(r.store, "putRun").mockImplementation((run) => {
      put(run);
      if (run.currentStepId === "c" && r.step("c")?.status === "done") saved.push(r.run());
    });
    await r.begin(graph);
    r.reply("news");
    r.reply(answer);
    expect(r.last().stepId).toBe(kept);
    expect(saved).toHaveLength(1);
    r.restart();
    r.store.putRun(saved[0]!);
    r.runner.recover();
    expect(r.last().stepId).toBe(kept);
    expect(r.step(skipped)?.status).toBe("skipped");
    expect(r.turns.some((turn) => turn.stepId === skipped)).toBe(false);
    r.reply("done");
    expect(r.run().status).toBe("completed");
  });

  it("stops before either action when a saved decision has no answer", async () => {
    const r = rig();
    await r.begin(branching());
    r.reply("news");
    const row = r.run();
    r.restart();
    row.stepRuns.find((item) => item.stepId === "c")!.status = "done";
    r.store.putRun(row);
    r.runner.recover();
    expect(r.step("c")?.errorCode).toBe("check_unclear");
    expect(r.turns.map((turn) => turn.stepId)).toEqual(["a", "c"]);
  });

  it("completes the run when the chosen branch goes nowhere", async () => {
    const r = rig();
    await r.begin(flow([bot("a", "ana", "Collect"), { id: "c", kind: "check", question: "Ok?", position: at }, bot("y", "ben", "Yes")], [link("a", "c"), link("c", "y", "yes")]));
    r.reply("news");
    r.reply("no");
    expect(r.run().status).toBe("completed");
    expect(r.step("y")?.status).toBe("skipped");
    expect(r.states.at(-1)).toEqual(["completed", "news"]);
  });

  it("fails when the answer is not a clear yes or no", async () => {
    const r = rig();
    await r.begin(branching());
    r.reply("news");
    r.reply("perhaps, it depends");
    expect(r.step("c")).toMatchObject({ status: "failed", errorCode: "check_unclear" });
    expect(r.step("c")?.error).toContain("perhaps, it depends");
    expect(r.step("y")?.status).toBe("not_run");
    expect(r.run().status).toBe("failed");
  });
});

describe("a wait step", () => {
  const waiting = () => flow([bot("a", "ana", "Collect"), { id: "w", kind: "wait", minutes: 10, position: at }, bot("b", "ben", "Write")], [link("a", "w"), link("w", "b")]);

  it("waits for its minutes, then goes on with the output it received", async () => {
    const r = rig();
    await r.begin(waiting());
    r.reply("news");
    expect(r.step("w")).toMatchObject({ status: "waiting", waitingFor: "time", output: "news" });
    expect(r.states.at(-1)![0]).toBe("waiting");
    r.time.advance(10 * MINUTE - 1);
    expect(r.turns).toHaveLength(1);
    r.time.advance(1);
    expect(r.last()).toMatchObject({ botId: "ben", stepId: "b" });
    expect(r.last().prompt).toContain("news");
    expect(r.step("w")?.status).toBe("done");
  });

  it("keeps its time across a restart, and a second recover does not arm it twice", async () => {
    const r = rig();
    await r.begin(waiting());
    r.reply("news");
    r.time.advance(4 * MINUTE);
    r.restart();
    r.runner.recover();
    r.runner.recover();
    r.time.advance(6 * MINUTE - 1);
    expect(r.turns).toHaveLength(1);
    r.time.advance(1);
    expect(r.turns).toHaveLength(2);
    expect(r.last().stepId).toBe("b");
  });

  it("goes on at once when the wait ended while Seira was off", async () => {
    const r = rig();
    await r.begin(waiting());
    r.reply("news");
    r.runner.close();
    r.time.advance(30 * MINUTE);
    r.restart();
    r.runner.recover();
    r.time.advance(0);
    expect(r.turns).toHaveLength(2);
  });
});

describe("a bot that is busy", () => {
  it("waits for it, looks again every 30 seconds, and starts when it is free", async () => {
    const r = rig();
    await r.begin();
    r.botStates.ben = "busy";
    r.reply("news");
    expect(r.turns).toHaveLength(1);
    expect(r.step("b")).toMatchObject({ status: "waiting", waitingFor: "bot" });
    expect(r.states.at(-1)).toEqual(["waiting", "Waiting for Ben to finish other work"]);
    r.time.advance(BUSY_POLL_MS);
    expect(r.turns).toHaveLength(1);
    r.botStates.ben = "ready";
    r.time.advance(BUSY_POLL_MS);
    expect(r.last()).toMatchObject({ botId: "ben", stepId: "b" });
    expect(r.step("b")).toMatchObject({ status: "running", attempts: 1 });
  });

  it("fails after three hours", async () => {
    const r = rig();
    await r.begin();
    r.botStates.ben = "busy";
    r.reply("news");
    for (let waited = 0; waited <= BUSY_MAX_MS + BUSY_POLL_MS; waited += BUSY_POLL_MS) r.time.advance(BUSY_POLL_MS);
    expect(r.step("b")).toMatchObject({ status: "failed", errorCode: "bot_busy_too_long", error: "Ben stayed busy for 3 hours." });
  });

  it("does not count a busy bounce of a turn as an attempt", async () => {
    const r = rig();
    await r.begin();
    r.last().settle({ ok: false, busy: true, error: "The chat is busy" });
    expect(r.step("a")).toMatchObject({ status: "waiting", waitingFor: "bot", attempts: 0 });
    r.time.advance(BUSY_POLL_MS);
    expect(r.turns).toHaveLength(2);
    expect(r.step("a")?.attempts).toBe(1);
  });
});

describe("a person's answer inside a step", () => {
  it("waits for the person while a question is open, and goes on when it is answered", async () => {
    const r = rig();
    await r.begin();
    r.runner.asked("t-ana", "Which account?");
    expect(r.step("a")).toMatchObject({ status: "waiting", waitingFor: "person" });
    expect(r.states.at(-1)).toEqual(["waiting", "Which account?"]);
    r.runner.asked("t-ana", null);
    expect(r.step("a")).toMatchObject({ status: "running" });
    expect(r.states.at(-1)).toEqual(["working", undefined]);
    r.reply("news");
    expect(r.last().stepId).toBe("b");
  });

  it("ignores a question in a chat that runs no step", async () => {
    const r = rig();
    await r.begin();
    r.runner.asked("t-other", "Which?");
    expect(r.step("a")?.status).toBe("running");
  });
});

describe("a restart in the middle of a step", () => {
  it("runs the step again once, and tells the bot", async () => {
    const r = rig();
    await r.begin();
    r.restart();
    r.runner.recover();
    expect(r.turns).toHaveLength(2);
    expect(r.last().prompt).toContain("Seira restarted while this step was running.");
    expect(r.step("a")?.attempts).toBe(2);
  });

  it("fails the step when it was cut a second time", async () => {
    const r = rig();
    await r.begin();
    for (let n = 1; n < STEP_ATTEMPTS; n++) { r.restart(); r.runner.recover(); }
    r.restart();
    r.runner.recover();
    expect(r.step("a")).toMatchObject({ status: "failed", errorCode: "restart_cut" });
    expect(r.run().status).toBe("failed");
  });

  it("goes on from a step that was done, and starts the post step again", async () => {
    const r = rig();
    await r.begin();
    r.reply("news");
    r.restart();
    r.runner.recover();
    expect(r.turns).toHaveLength(3);
    r.reply("digest");
    r.restart();
    r.runner.recover();
    expect(r.posts).toHaveLength(2);
  });

  it("ends a run whose routine run ended while Seira was off, and leaves a queued one", async () => {
    const r = rig();
    await r.begin();
    const row = r.routineRuns.get("run-1")!;
    Object.assign(row, { status: "queued" });
    r.restart();
    r.runner.recover();
    expect(r.run().status).toBe("active");
    Object.assign(row, { status: "cancelled", error: "Stopped" });
    r.runner.recover();
    expect(r.run().status).toBe("stopped");
    expect(r.step("a")).toMatchObject({ status: "failed", errorCode: "run_stopped", error: "Stopped" });
  });
});

describe("stopping a run", () => {
  it("stops the turn and marks the steps when the routine run is cancelled", async () => {
    const r = rig();
    await r.begin();
    const row = r.routineRuns.get("run-1")!;
    Object.assign(row, { status: "running" });
    r.runner.routineRunChanged(row);
    expect(r.run().status).toBe("active");
    Object.assign(row, { status: "cancelled", error: "Stopped by you" });
    r.runner.routineRunChanged(row);
    expect(r.run().status).toBe("stopped");
    expect(r.step("a")).toMatchObject({ status: "failed", errorCode: "run_stopped", error: "Stopped by you" });
    expect(r.step("b")?.status).toBe("not_run");
    expect(r.stopped).toEqual([["ana", "t-ana"]]);
    r.reply("late");
    expect(r.turns).toHaveLength(1);
    expect(r.run().status).toBe("stopped");
  });

  it("names the run limit", async () => {
    const r = rig();
    await r.begin();
    const row = r.routineRuns.get("run-1")!;
    Object.assign(row, { status: "failed", errorCode: "routines.server.overLimit", error: "Stopped: this run ran longer than the 12-hour limit" });
    r.runner.routineRunChanged(row);
    expect(r.run().status).toBe("failed");
    expect(r.step("a")?.errorCode).toBe("run_limit");
  });

  it("drops a wait's timer", async () => {
    const r = rig();
    await r.begin(flow([bot("a", "ana", "Collect"), { id: "w", kind: "wait", minutes: 5, position: at }, bot("b", "ben", "Write")], [link("a", "w"), link("w", "b")]));
    r.reply("news");
    const row = r.routineRuns.get("run-1")!;
    Object.assign(row, { status: "cancelled" });
    r.runner.routineRunChanged(row);
    r.time.advance(10 * MINUTE);
    expect(r.turns).toHaveLength(1);
  });

  it("ignores a routine run that is no workflow's", async () => {
    const r = rig();
    await r.begin();
    const plain = { ...r.routineRuns.get("run-1")!, status: "cancelled" } as RoutineRun;
    delete (plain as { workflowId?: string }).workflowId;
    r.runner.routineRunChanged(plain);
    expect(r.run().status).toBe("active");
  });
});

describe("running again from a step", () => {
  it("does not reuse a downstream message or its receipt in a new run", async () => {
    const r = rig();
    await r.begin();
    r.reply("news"); r.reply("first");
    r.posts[0]!.written("first-id");
    r.time.advance(BUSY_MAX_MS + 1);
    const second = r.routineRun("run-2");
    r.runner.prepareFrom(second, r.run(), "b", chain());
    await r.runner.start(second, "t-ana", () => {});
    r.reply("revised");
    expect(r.posts[1]?.text).toBe("revised");
    r.posts[1]!.written("new-id");
    expect(r.step("p", "run-2")).toMatchObject({ status: "done", postedMessageId: "new-id" });
  });

  it("carries the finished steps over and starts at the chosen step with its input", async () => {
    const r = rig();
    await r.begin();
    r.reply("news");
    r.last().settle({ ok: false, error: "boom" });
    const old = r.run("run-1");
    const second = r.routineRun("run-2", { threadId: "t-new" });
    r.runner.prepareFrom(second, old, "b", chain());
    const prepared = r.run("run-2");
    expect(prepared).toMatchObject({ fromRunId: "run-1", startStepId: "b", status: "active", input: { fromStepId: "a", output: "news" } });
    expect(prepared.stepRuns).toMatchObject([{ stepId: "a", status: "done", carried: true, output: "news" }]);

    await r.runner.start(second, "t-new", () => {});
    expect(r.last()).toMatchObject({ botId: "ben", stepId: "b", threadId: "t-ben" });
    expect(r.last().prompt).toContain("news");
    expect(r.run("run-2").threads).toMatchObject({ ana: "t-new", ben: "t-ben" });
    r.reply("digest");
    r.posts.at(-1)!.written();
    expect(r.run("run-2").status).toBe("completed");
    expect(r.step("a", "run-2")).toMatchObject({ carried: true, status: "done" });
  });

  it("refuses a step that the workflow no longer has", async () => {
    const r = rig();
    await r.begin();
    expect(() => r.runner.prepareFrom(r.routineRun("run-2"), r.run(), "gone", chain())).toThrow("That step is no longer in the workflow.");
    expect(r.store.run("run-2")).toBeNull();
  });
});

describe("the run limit of a routine run", () => {
  const kept = () => {
    const time = clock(Date.parse("2026-11-16T08:00:00Z"));
    const dir = mkdtempSync(join(tmpdir(), "wfr-"));
    dirs.push(dir);
    const store = openWorkflowStore(dir);
    stores.push(store);
    const turns: StepTurn[] = [];
    const stopped: string[] = [];
    const workflow = flow([bot("a", "ana", "Collect"), { id: "w", kind: "wait", minutes: 1_000, position: at }, bot("b", "ana", "Write")], [link("a", "w"), link("w", "b")]);
    store.putWorkflow(workflow);
    let manager!: RoutineManager;
    const runner = createWorkflowRunner({
      now: time.now, setTimer: time.setTimer, store, botName, botState: () => "ready",
      threadFor: (_run, botId) => `t-${botId}`,
      startTurn: (turn) => { turns.push(turn); },
      stopTurn: async (_botId, threadId) => { stopped.push(threadId); },
      post: (_run, _stepId, _text, written) => written("receipt"),
      runState: (runId, state, detail) => manager.workflowRunState(runId, state, detail),
      routineRun: (runId) => manager.listRuns().find((candidate) => candidate.id === runId) ?? null,
      routines: () => manager.listRoutines(),
      runs: () => manager.listRuns(),
      emit: () => {},
    });
    runners.push(runner);
    const dataDir = mkdtempSync(join(tmpdir(), "wfr-"));
    dirs.push(dataDir);
    manager = new RoutineManager({
      file: join(dataDir, "routines.json"),
      now: time.now,
      emit: () => {},
      botState: () => "ready",
      goalState: () => "missing",
      createTask: () => ({ threadId: "t-ana" }),
      createGoalTask: () => ({ threadId: "unused" }),
      startTurn: async () => { throw new Error("a workflow run never starts a plain bot turn"); },
      interruptTurn: async () => {},
      onRunChanged: (run) => runner.routineRunChanged(run),
      workflowCopy: (id) => (id === "w1" ? workflowCopy(workflow, botName) : null),
      startWorkflow: (run, threadId, onDispatchError) => runner.start(run, threadId, onDispatchError),
    });
    const routine = manager.create({ name: "Morning", workflowId: "w1", prompt: "x", botId: "ana", schedule: { type: "interval", everyMinutes: 24 * 60, anchorAt: time.now() + 7 * 24 * 60 * MINUTE } });
    const started = manager.runNow(routine.id)!;
    return { time, store, turns, stopped, manager, started, minute: async (count: number, every = MINUTE) => { for (let n = 0; n < count; n++) { time.advance(every); await manager.tick(); } } };
  };

  it("stops a step that works for twelve hours, and stops its turn", async () => {
    const k = kept();
    await k.manager.tick();
    expect(k.turns).toHaveLength(1);
    await k.minute(715);
    expect(k.manager.listRuns().find((run) => run.id === k.started.id)?.status).toBe("running");
    await k.minute(10);
    const row = k.manager.listRuns().find((run) => run.id === k.started.id)!;
    expect(row).toMatchObject({ status: "failed", errorCode: "routines.server.overLimit" });
    expect(k.store.run(k.started.id)).toMatchObject({ status: "failed" });
    expect(k.store.run(k.started.id)!.stepRuns.find((step) => step.stepId === "a")).toMatchObject({ status: "failed", errorCode: "run_limit" });
    expect(k.stopped).toContain("t-ana");
  });

  it("does not count the time of a wait", async () => {
    const k = kept();
    await k.manager.tick();
    k.turns[0]!.settle({ ok: true, text: "news" });
    expect(k.manager.listRuns().find((run) => run.id === k.started.id)).toMatchObject({ status: "waiting" });
    await k.minute(40, 30 * MINUTE);
    expect(k.turns).toHaveLength(2);
    expect(k.manager.listRuns().find((run) => run.id === k.started.id)?.status).toBe("running");
    k.turns[1]!.settle({ ok: true, text: "digest" });
    const row = k.manager.listRuns().find((run) => run.id === k.started.id)!;
    expect(row.status).toBe("completed");
    expect(row.workedMs ?? 0).toBeLessThan(60 * MINUTE);
    expect(k.store.run(k.started.id)!.status).toBe("completed");
  });
});

describe("a turn that keeps bouncing off a busy chat", () => {
  it("fails after three hours, because the busy clock keeps running between starts", async () => {
    const r = rig();
    await r.begin();
    for (let waited = 0; waited <= BUSY_MAX_MS + 2 * BUSY_POLL_MS && r.run().status === "active"; waited += BUSY_POLL_MS) {
      if (r.step("a")?.status === "running") r.last().settle({ ok: false, busy: true, error: "The chat is busy" });
      r.time.advance(BUSY_POLL_MS);
    }
    expect(r.step("a")).toMatchObject({ status: "failed", errorCode: "bot_busy_too_long" });
    expect(r.run().status).toBe("failed");
  });

  it("starts the busy clock again for the next step after a turn really ran", async () => {
    const r = rig();
    await r.begin();
    r.last().settle({ ok: false, busy: true, error: "The chat is busy" });
    r.time.advance(BUSY_POLL_MS);
    expect(r.step("a")?.busySince).toBeDefined();
    r.reply("news");
    expect(r.step("a")?.busySince).toBeUndefined();
  });
});

describe("what a waiting run says", () => {
  it("names a time wait without a clock time", async () => {
    const r = rig();
    await r.begin(flow([bot("a", "ana", "Collect"), { id: "w", kind: "wait", minutes: 10, position: at }, bot("b", "ben", "Write")], [link("a", "w"), link("w", "b")]));
    r.reply("news");
    expect(r.states.at(-1)).toEqual(["waiting", "Waiting for the planned time"]);
    expect(r.states.at(-1)![1]).not.toMatch(/\d{4}-\d\d-\d\d|T\d\d:/);
  });
});

describe("a step of a kind this version does not know", () => {
  it("fails the step with a reason instead of completing the run", async () => {
    const r = rig();
    await r.begin(flow([bot("a", "ana", "Collect"), { id: "x", kind: "future", position: at } as unknown as WorkflowStep], [link("a", "x")]));
    r.reply("news");
    expect(r.run().status).toBe("failed");
    expect(r.step("x")).toMatchObject({ status: "failed", errorCode: "turn_failed" });
    expect(r.step("x")?.error).toContain("newer version");
  });
});

describe("every automation setting on a workflow run", () => {
  const sel = (model: string) => ({ instanceId: "codex", model });
  const routineOf = (over: Partial<Routine> = {}): Routine => ({ id: "r-1", name: "Morning", botId: "ana", ...over } as Routine);
  const three = (b: Partial<Extract<WorkflowStep, { kind: "bot" }>> = {}) => flow(
    [bot("a", "ana", "Collect"), { ...bot("b", "ben", "Write"), ...b } as WorkflowStep, bot("c", "ana", "Send")],
    [link("a", "b"), link("b", "c")],
  );

  it("a step with a chosen model runs with that model and other steps keep theirs", async () => {
    const r = rig();
    r.routineList.push(routineOf({ modelSelection: sel("base") }));
    await r.begin(three({ modelSelection: sel("own") }));
    expect(r.last()).toMatchObject({ stepId: "a", modelSelection: sel("base") });
    r.reply("one");
    expect(r.last()).toMatchObject({ stepId: "b", modelSelection: sel("own") });
    expect(r.threadCalls.at(-1)).toMatchObject({ botId: "ben", options: { own: true, modelSelection: sel("own") } });
    r.reply("two");
    expect(r.last()).toMatchObject({ stepId: "c", modelSelection: sel("base"), threadId: "t-ana" });
    r.reply("three");
    expect(r.run().status).toBe("completed");
  });

  it("opens the first chat on the routine's model, and a later bot on that model too", async () => {
    const r = rig();
    r.routineList.push(routineOf({ modelSelection: sel("base") }));
    await r.begin(three());
    r.reply("one");
    expect(r.threadCalls.at(-1)).toMatchObject({ botId: "ben", options: { own: false, modelSelection: sel("base") } });
  });

  it("read-and-draft access applies to every bot step", async () => {
    const r = rig();
    r.store.putWorkflow(three());
    await r.runner.start(r.routineRun("run-1", { access: "read-and-draft" }), "t-ana", () => {});
    r.reply("one"); r.reply("two");
    expect(r.turns.map((turn) => turn.access)).toEqual(["read-and-draft", "read-and-draft", "read-and-draft"]);
    expect(r.bound).toEqual(expect.arrayContaining([{ threadId: "t-ben", access: "read-and-draft" }, { threadId: "t-ana", access: "read-and-draft" }]));
    expect(r.bound.every((row) => row.access === "read-and-draft")).toBe(true);
  });

  it("a step's own access holds for that step only", async () => {
    const r = rig();
    await r.begin(three({ access: "read-and-draft" }));
    r.reply("one"); r.reply("two");
    expect(r.turns.map((turn) => turn.access)).toEqual([undefined, "read-and-draft", undefined]);
    expect(r.bound).toContainEqual({ threadId: "t-ben", access: "read-and-draft" });
  });

  it("a check runs in the chat of the bot step before it, with that step's access", async () => {
    const r = rig();
    const withCheck = flow(
      [{ ...bot("a", "ana", "Collect"), access: "read-and-draft" } as WorkflowStep, { id: "k", kind: "check", question: "Is it ready?", position: at }, bot("b", "ben", "Write")],
      [link("a", "k"), link("k", "b", "yes")],
    );
    await r.begin(withCheck);
    r.reply("news");
    expect(r.last()).toMatchObject({ stepId: "k", threadId: "t-ana", access: "read-and-draft" });
  });

  it("runs on a cloud computer for every step, and reports each step's status", async () => {
    const r = rig();
    r.store.putWorkflow(three());
    await r.runner.start(r.routineRun("run-1", { runOn: "cloud" }), "t-ana", () => {});
    r.reply("one"); r.reply("two"); r.reply("three");
    expect(r.turns.map((turn) => turn.run.runOn)).toEqual(["cloud", "cloud", "cloud"]);
    expect(r.run().stepRuns.map((step) => [step.stepId, step.status])).toEqual([["a", "done"], ["b", "done"], ["c", "done"]]);
    expect(r.run().status).toBe("completed");
  });

  it("hands the last result to the briefing, from the chat of the last bot step", async () => {
    const r = rig();
    r.store.putWorkflow(three());
    await r.runner.start(r.routineRun("run-1", { deliver: "brief" }), "t-ana", () => {});
    r.reply("one"); r.reply("two"); r.reply("final");
    expect(r.briefed).toEqual(["t-ana"]);
    expect(r.posts).toEqual([]);
  });

  it("posts the last result for a post delivery that has no post step, and only once", async () => {
    const r = rig();
    r.store.putWorkflow(three());
    await r.runner.start(r.routineRun("run-1", { postsResult: true }), "t-ana", () => {});
    r.reply("one"); r.reply("two"); r.reply("final answer");
    expect(r.posts).toMatchObject([{ stepId: "c", text: "final answer" }]);
    expect(r.states.at(-1)).toEqual(["waiting", WORKFLOW_DELIVERY_WAIT]);
    expect(r.run().status).toBe("active");
    r.runner.recover();
    expect(r.posts).toHaveLength(1);
    r.posts[0]!.written("msg-1");
    expect(r.run().status).toBe("completed");
    expect(r.step("c")?.postedMessageId).toBe("msg-1");
    expect(r.states.at(-1)).toEqual(["completed", "final answer"]);
    const second = rig();
    second.store.putWorkflow(chain());
    await second.runner.start(second.routineRun("run-1", { postsResult: true }), "t-ana", () => {});
    second.reply("one"); second.reply("two");
    second.posts[0]!.written();
    expect(second.posts).toHaveLength(1);
    expect(second.posts[0]).toMatchObject({ stepId: "p" });
  });

  it("recovers an implicit delivery without another bot turn or a second completion", async () => {
    const r = rig();
    r.store.putWorkflow(three());
    await r.runner.start(r.routineRun("run-1", { postsResult: true }), "t-ana", () => {});
    r.reply("one"); r.reply("two"); r.reply("final");
    r.restart().recover();
    expect(r.turns).toHaveLength(3);
    expect(r.posts.map((post) => post.stepId)).toEqual(["c", "c"]);
    r.posts[0]!.written("old");
    expect(r.run().status).toBe("active");
    r.posts[1]!.written("receipt");
    r.posts[1]!.written("duplicate");
    expect(r.step("c")?.postedMessageId).toBe("receipt");
    expect(r.states.filter(([state]) => state === "completed")).toHaveLength(1);
  });

  it.each([true, false])("fails a required delivery without a receipt, explicit = %s", async (explicit) => {
    const r = rig();
    r.store.putWorkflow(explicit ? chain() : three());
    await r.runner.start(r.routineRun("run-1", { postsResult: true }), "t-ana", () => {});
    r.reply("one"); r.reply("two");
    if (!explicit) r.reply("three");
    r.posts[0]!.written("");
    expect(r.run().status).toBe("failed");
    expect(r.step(explicit ? "p" : "c")?.error).toContain("destination");
    expect(r.states.at(-1)?.[0]).toBe("failed");
  });

  it("keeps the delivery deadline across a restart and ignores a late receipt", async () => {
    const r = rig();
    await r.begin();
    r.reply("one"); r.reply("two");
    r.time.advance(BUSY_MAX_MS - 1);
    r.restart().recover();
    r.time.advance(1);
    r.posts.at(-1)!.written();
    expect(r.step("p")?.error).toContain("3 hours");
    expect(r.run().status).toBe("failed");
  });

  it("same conversation: a step goes on in the chat its earlier run used", async () => {
    const r = rig();
    r.store.putWorkflow(three());
    await r.runner.start(r.routineRun("run-1", { sameConversation: true }), "t-ana", () => {});
    r.reply("one"); r.reply("two"); r.reply("three");
    const earlier = r.step("b")!.threadId!;
    expect(r.threadCalls.find((call) => call.botId === "ben")?.options).toMatchObject({ own: true });
    await r.runner.start(r.routineRun("run-2", { sameConversation: true }), "t-ana", () => {});
    r.reply("one"); r.reply("two");
    expect(r.threadCalls.filter((call) => call.botId === "ben").at(-1)?.options.reuse).toBe(earlier);
    expect(r.step("b", "run-2")?.threadId).toBe(earlier);
  });

  it("a start at the limit reset runs the steps from the first step, in the chat it joined", async () => {
    const r = rig();
    r.store.putWorkflow(three());
    await r.runner.start(r.routineRun("run-1", { threadId: "t-joined" }), "t-joined", () => {});
    expect(r.last()).toMatchObject({ stepId: "a", threadId: "t-joined" });
    r.reply("one"); r.reply("two"); r.reply("three");
    expect(r.turns.map((turn) => turn.stepId)).toEqual(["a", "b", "c"]);
    expect(r.run().status).toBe("completed");
  });

  it("checks: the items of the check start the first step, and the run ends after the last step", async () => {
    const r = rig();
    r.store.putWorkflow(three());
    await r.runner.start(r.routineRun("run-1", { checkKey: "chk-1", prompt: "ITEMS 3 new mails" }), "t-ana", () => {});
    expect(r.last().prompt).toContain("ITEMS 3 new mails");
    expect(r.last().prompt).toContain('from="event"');
    r.reply("one");
    expect(r.run().status).toBe("active");
    r.reply("two"); r.reply("three");
    expect(r.run().status).toBe("completed");
    expect(r.states.at(-1)?.[0]).toBe("completed");
  });
});

describe("whose text a step gets", () => {
  it("names the chat of the last step with one, through a rule, to a step, an AI check and a post", async () => {
    const r = rig();
    await r.begin(flow([
      bot("a", "ana", "Collect"),
      { id: "rule", kind: "rule", field: "count", operator: "gte", value: 1, position: at },
      bot("b", "ben", "Write"),
      { id: "check", kind: "check", question: "Good?", position: at },
      { id: "p", kind: "post", position: at },
    ], [link("a", "rule"), link("rule", "b", "yes"), link("b", "check"), link("check", "p", "yes")]));
    expect(r.taken).toEqual([]);
    r.reply('{"count": 2}');
    const a = r.step("a")!.threadId!, b = r.step("b")!.threadId!;
    expect(r.taken).toEqual([[a, b]]);
    r.reply("Written");
    const check = r.step("check")!.threadId!;
    expect(r.taken).toEqual([[a, b], [b, check]]);
    r.reply("YES");
    expect(r.posts).toMatchObject([{ stepId: "p", from: check }]);
  });

  it("still names it when the step runs again", async () => {
    const r = rig();
    await r.begin(chain());
    r.reply("First");
    const from = r.step("a")!.threadId!;
    const old = r.run();
    const second = r.routineRun("run-2", { threadId: "t-new" });
    r.runner.prepareFrom(second, old, "b", chain());
    expect(r.run("run-2").input).toMatchObject({ output: "First", threadId: from });
    r.taken.length = 0;
    await r.runner.start(second, "t-new", () => {});
    expect(r.taken).toEqual([[from, r.step("b", "run-2")!.threadId]]);
  });
});

it("carries the last report only from a run the AI account may read, and ties the chat to it", async () => {
  const r = rig();
  r.routineList.push({ id: "r-1", continuity: true } as Routine);
  await r.begin(chain());
  r.reply("First");
  r.reply("Last week's words");
  r.routineRun("run-1", { status: "completed", finishedAt: 5, output: "Last week's words" });
  await r.begin(chain(), "run-2");
  expect(r.last().prompt).toContain("Last week's words");
  expect(r.taken).toContainEqual(["run-1", r.step("a", "run-2")!.threadId]);
  r.unreadable.add("run-1");
  r.routineRuns.delete("run-2");
  await r.begin(chain(), "run-3");
  expect(r.last().prompt).not.toContain("Last week's words");
});

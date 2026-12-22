// Work a usage limit cut off, continued by the server itself: which conversations, how often, and what ends the wait.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { RuntimeEvent } from "../shared/runtime-events.ts";
import { createLimitContinuations, cutOffContinuations, limitContinuation, MAX_AUTOMATIC_CONTINUATIONS, waitingContinuation } from "./limit-continuations.ts";
import { CONTINUATION_SPACING_MS } from "./routine-catch-up.ts";
import { RoutineManager, type RoutineRun } from "./routines.ts";

const START = Date.parse("2026-10-19T09:00:00Z");
const HOUR = 3_600_000, MINUTE = 60_000;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function harness(over: { enabled?: () => boolean; mayContinue?: (botId: string, threadId: string) => boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seira-limit-continuations-"));
  dirs.push(dir);
  let now = START, enabled = true;
  const resets = new Map<string, number | null>([["claude", START + 2 * HOUR]]);
  const engines = new Map<string, string>();
  const started: Array<{ threadId: string; prompt: string; at: number }> = [];
  const failed: RoutineRun[] = [], followed: string[] = [], created: string[] = [], removed: string[] = [];
  const open = () => {
    let routines: RoutineManager | null = null;
    const service = createLimitContinuations({
      file: join(dir, "limit-continuations.json"), routines: () => routines, enabled: over.enabled ?? (() => enabled),
      mayContinue: over.mayContinue ?? (() => true),
      threadTitle: (_botId, threadId) => threadId === "gone" ? null : `Report ${threadId}`,
      threadEngine: (_botId, threadId) => engines.get(threadId) ?? "claude",
      engineName: () => "Claude", later: (work) => work(),
      created: (id) => created.push(id), removed: (id) => removed.push(id),
    });
    routines = new RoutineManager({
      file: join(dir, "routines.json"), now: () => now, botState: () => "ready", createTask: () => ({ threadId: "new-thread" }),
      joinConversation: (run) => run.sourceThreadId ?? null, limitResetAt: (engine) => resets.get(engine) ?? null,
      startTurn: async (_botId, threadId, prompt) => { started.push({ threadId, prompt, at: now }); },
      onRunFailed: (run) => { if (service.runStopped(run)) followed.push(run.id); else failed.push(run); },
    });
    return { routines, service };
  };
  let current = open();
  const limitError = (threadId: string, reset?: number): RuntimeEvent[] => [
    { type: "runtime.error", threadId, message: "Claude usage limit reached", limit: "engine", ...(reset ? { limitResetsAt: reset } : {}) } as RuntimeEvent,
    { type: "turn.completed", threadId, ok: false, stopReason: "error" } as RuntimeEvent,
  ];
  return {
    get routines() { return current.routines; }, get service() { return current.service; },
    started, failed, followed, created, removed, resets, engines,
    at: (next: number) => { now = next; }, now: () => now, turnOff: () => { enabled = false; },
    restart: () => { current = open(); },
    waiting: (threadId = "t-1") => waitingContinuation(current.routines.listRoutines(), { botId: "scout", threadId }),
    automatic: () => current.routines.listRoutines().filter((routine) => routine.autoContinue),
    refuseRun: (threadId: string, reset?: number) => { for (const event of limitError(threadId, reset)) current.routines.handleRuntimeEvent(event); },
    finishRun: (threadId: string) => current.routines.handleRuntimeEvent({ type: "turn.completed", threadId, ok: true, stopReason: "end_turn" } as RuntimeEvent),
  };
}

describe("a turn stopped by its AI's usage limit", () => {
  it("continues by itself in that conversation a minute after the reset, and is marked as Seira's own", async () => {
    const h = harness();
    const routine = h.service.turnStopped("scout", "t-1")!;
    expect(routine).toMatchObject({ autoContinue: true, enabled: true, sourceThreadId: "t-1", name: "Continue “Report t-1”", nextRunAt: START + 2 * HOUR + MINUTE,
      schedule: { type: "limit_reset", engine: "claude", repeat: "once" } });
    expect(routine.modelSelection).toBeUndefined();
    expect(routine.prompt).toContain("check the current state first");
    expect(routine.prompt).toContain("do not redo what is already done");
    expect(h.created).toEqual([routine.id]);
    h.at(START + 2 * HOUR + MINUTE);
    await h.routines.tick();
    expect(h.started.map((turn) => turn.threadId)).toEqual(["t-1"]);
  });

  it("waits with no time while the reset is not known, and takes the time once it is", () => {
    const h = harness();
    h.resets.set("claude", null);
    expect(h.service.turnStopped("scout", "t-1")).toMatchObject({ enabled: true, nextRunAt: null });
    h.resets.set("claude", START + HOUR);
    h.routines.retimeLimitResets();
    expect(h.waiting()?.nextRunAt).toBe(START + HOUR + MINUTE);
  });

  it("does not continue with the setting off, in a conversation it may not continue, or one that is gone", () => {
    const off = harness({ enabled: () => false });
    expect(off.service.turnStopped("scout", "t-1")).toBeUndefined();
    const guest = harness({ mayContinue: (_botId, threadId) => threadId !== "guest" });
    expect(guest.service.turnStopped("scout", "guest")).toBeUndefined();
    expect(guest.service.turnStopped("scout", "gone")).toBeUndefined();
    expect([...off.routines.listRoutines(), ...guest.routines.listRoutines()]).toEqual([]);
  });

  it("keeps one waiting continuation a conversation, whoever made it", () => {
    const h = harness();
    const own = h.routines.create({ name: "Mine", prompt: "Finish it.", botId: "scout", schedule: { type: "limit_reset", engine: "claude" } }, undefined, { threadId: "t-1" });
    h.routines.update(own.id, { name: "Mine, renamed" });
    expect(h.service.turnStopped("scout", "t-1")?.id).toBe(own.id);
    const first = h.service.turnStopped("scout", "t-2")!;
    expect(h.service.turnStopped("scout", "t-2")?.id).toBe(first.id);
    expect(h.routines.listRoutines()).toHaveLength(2);
  });
});

it("tells the ones that only pick the work up again from a task planned for the reset", () => {
  const h = harness();
  const plan = (prompt: string, threadId: string) =>
    h.routines.create({ name: "Mine", prompt, botId: "scout", schedule: { type: "limit_reset", engine: "claude" } }, { action: "create", requestId: threadId, messageId: `m-${threadId}`, botId: "scout", threadId, fingerprintVersion: 1, fingerprint: threadId });
  const cutOff = (threadId: string) => cutOffContinuations(h.routines.listRoutines(), { botId: "scout", threadId }).map(({ id }) => id);
  plan("Send the report.", "t-1");
  const pressed = plan(limitContinuation("Report t-2", { id: "claude", name: "Claude" }).instructions, "t-2");
  const automatic = h.service.turnStopped("scout", "t-3")!;
  expect([cutOff("t-1"), cutOff("t-2"), cutOff("t-3")]).toEqual([[], [pressed.id], [automatic.id]]);
});

describe("what ends the wait", () => {
  it("a message from the person in that conversation removes only Seira's own one there", () => {
    const h = harness();
    h.service.turnStopped("scout", "t-1");
    const other = h.service.turnStopped("scout", "t-2")!;
    const own = h.routines.create({ name: "Mine", prompt: "Finish it.", botId: "scout", schedule: { type: "limit_reset", engine: "claude" } }, undefined, { threadId: "t-3" });
    h.routines.update(own.id, { durationMinutes: 45 });
    for (const threadId of ["t-1", "t-3"]) h.service.personWrote(threadId);
    expect(h.routines.listRoutines().map((routine) => routine.id).toSorted()).toEqual([other.id, own.id].toSorted());
    expect(h.removed).toHaveLength(1);
  });

  it("an edit makes it the person's, so a later message leaves it", () => {
    const h = harness();
    const routine = h.service.turnStopped("scout", "t-1")!;
    expect(h.routines.update(routine.id, { prompt: "Only finish the summary." })?.autoContinue).toBeUndefined();
    h.service.personWrote("t-1");
    expect(h.waiting()?.id).toBe(routine.id);
  });

  it("turning the setting off removes every waiting one and makes no more", () => {
    const h = harness();
    h.service.turnStopped("scout", "t-1");
    h.service.turnStopped("scout", "t-2");
    h.turnOff();
    h.service.turnedOff();
    expect(h.routines.listRoutines()).toEqual([]);
    expect(h.service.turnStopped("scout", "t-1")).toBeUndefined();
  });

  it("a deleted conversation takes its one with it", () => {
    const h = harness();
    h.service.turnStopped("scout", "t-1");
    h.service.conversationDeleted("t-1");
    expect(h.routines.listRoutines()).toEqual([]);
  });

  it("never cuts off a continuation that already runs", async () => {
    const h = harness();
    h.service.turnStopped("scout", "t-1");
    h.at(START + 2 * HOUR + MINUTE);
    await h.routines.tick();
    h.service.personWrote("t-1");
    expect(h.routines.listRuns().map((run) => run.status)).toEqual(["running"]);
    expect(h.automatic()).toHaveLength(1);
  });
});

describe("continuations that meet the limit again", () => {
  /** The waiting continuation runs and its turn is refused until a later reset. */
  const refusedAgain = async (h: ReturnType<typeof harness>, threadId = "t-1") => {
    h.at(h.waiting(threadId)!.nextRunAt!);
    const next = h.now() + 5 * HOUR;
    h.resets.set("claude", next);
    await h.routines.tick();
    h.refuseRun(threadId, next);
  };

  it("are followed by at most three in a row, then the person decides", async () => {
    const h = harness();
    h.service.turnStopped("scout", "t-1");
    for (let run = 1; run < MAX_AUTOMATIC_CONTINUATIONS; run += 1) {
      await refusedAgain(h);
      expect(h.waiting(), `run ${run}`).toMatchObject({ autoContinue: true, nextRunAt: h.now() + 5 * HOUR + MINUTE });
      expect(h.automatic(), "the one that ran is gone").toHaveLength(1);
    }
    await refusedAgain(h);
    expect(h.started).toHaveLength(MAX_AUTOMATIC_CONTINUATIONS);
    expect(h.waiting()).toBeUndefined();
    expect(h.followed).toHaveLength(MAX_AUTOMATIC_CONTINUATIONS - 1);
    expect(h.failed).toMatchObject([{ ownerCause: "usage_limit" }]);
    expect(h.service.runGaveUp(h.failed[0]!)).toBe(true);
    expect(h.service.turnStopped("scout", "t-1")).toBeUndefined();
  });

  it("start counting again after a message from the person or a turn that worked", () => {
    for (const again of ["personWrote", "turnWorked"] as const) {
      const h = harness();
      const stop = () => { const made = h.service.turnStopped("scout", "t-1"); if (made) h.routines.remove(made.id); return made; };
      for (let made = 0; made < MAX_AUTOMATIC_CONTINUATIONS; made += 1) expect(stop()).toBeDefined();
      expect(stop()).toBeUndefined();
      h.service[again]("t-1");
      expect(stop(), again).toBeDefined();
    }
  });

  it("keep the count and the mark across a restart", () => {
    const h = harness();
    for (let made = 0; made < MAX_AUTOMATIC_CONTINUATIONS - 1; made += 1) h.routines.remove(h.service.turnStopped("scout", "t-1")!.id);
    h.service.turnStopped("scout", "t-1");
    h.restart();
    expect(h.waiting()?.autoContinue).toBe(true);
    h.routines.remove(h.waiting()!.id);
    expect(h.service.turnStopped("scout", "t-1")).toBeUndefined();
    h.service.turnStopped("scout", "t-2");
    h.restart();
    h.service.personWrote("t-2");
    expect(h.routines.listRoutines()).toEqual([]);
  });

  it("leave a run that failed for another reason to the routines' own retry", async () => {
    const h = harness();
    h.service.turnStopped("scout", "t-1");
    h.at(START + 2 * HOUR + MINUTE);
    await h.routines.tick();
    h.routines.handleRuntimeEvent({ type: "turn.completed", threadId: "t-1", ok: false, stopReason: "refusal" } as RuntimeEvent);
    expect(h.waiting()).toBeUndefined();
    expect(h.failed).toHaveLength(1);
  });
});

describe("several conversations waiting for one AI", () => {
  it("start a minute apart, the one stopped last first; another AI's start on their own", async () => {
    const h = harness();
    h.engines.set("codex-1", "codex");
    h.resets.set("codex", START + 2 * HOUR);
    for (const threadId of ["t-1", "t-2", "codex-1", "t-3"]) { h.at(h.now() + MINUTE); h.service.turnStopped("scout", threadId); }
    const due = START + 2 * HOUR + MINUTE;
    h.at(due);
    await h.routines.tick();
    expect(h.started.map((turn) => turn.threadId).toSorted()).toEqual(["codex-1", "t-3"]);
    h.restart();
    h.at(due + CONTINUATION_SPACING_MS);
    await h.routines.tick();
    expect(h.started.at(-1)).toMatchObject({ threadId: "t-2" });
    expect(h.started.some((turn) => turn.threadId === "t-1")).toBe(false);
    h.at(due + 2 * CONTINUATION_SPACING_MS);
    await h.routines.tick();
    expect(h.started.at(-1)).toMatchObject({ threadId: "t-1" });
  });

  it("a message from the person also removes one that is queued behind the others", async () => {
    const h = harness();
    h.service.turnStopped("scout", "t-1");
    h.at(START + MINUTE);
    h.service.turnStopped("scout", "t-2");
    h.at(START + 2 * HOUR + MINUTE);
    await h.routines.tick();
    h.service.personWrote("t-1");
    h.at(START + 3 * HOUR);
    await h.routines.tick();
    expect(h.started.map((turn) => turn.threadId)).toEqual(["t-2"]);
  });

  it("one that comes due later goes behind those still queued", async () => {
    const h = harness();
    for (const threadId of ["t-1", "t-2"]) { h.at(h.now() + 1); h.service.turnStopped("scout", threadId); }
    h.at(START + 2 * HOUR + MINUTE);
    await h.routines.tick();
    h.service.turnStopped("scout", "t-3");
    h.at(h.now() + 1);
    await h.routines.tick();
    expect(h.started.map((turn) => turn.threadId)).toEqual(["t-2"]);
    const queued = h.routines.listRuns().filter((run) => run.status === "queued");
    expect(queued.map((run) => run.retryAt! - (START + 2 * HOUR + MINUTE)).toSorted((a, b) => a - b)).toEqual([CONTINUATION_SPACING_MS, 2 * CONTINUATION_SPACING_MS]);
  });
});

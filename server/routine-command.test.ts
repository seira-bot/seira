import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";

import { skillCommandTurnText } from "../shared/skill-command.ts";
import { TurnNotStartedError } from "./contracts.ts";
import { createWorkflowHost, type WorkflowTurnOptions } from "./host/workflow-host.ts";
import type { BotRecord } from "./store.ts";
import { expandAutomationCommand, type CommandAccepted } from "./routine-command.ts";
import { ROUTINE_RETRY_MS } from "./routine-recovery.ts";
import { RoutineManager, type RoutineManagerOptions, type RoutineRun } from "./routines.ts";

const start = Date.parse("2026-01-01T12:00:00Z");
const call = { name: "standup", sha256: "a".repeat(64), revision: "b".repeat(64), context: "c".repeat(64) };
const attempt = { botId: "reporter", threadId: "daily", revision: call.revision, destination: "route-one", generation: "first", calls: [call] };
const accept = async () => ({ turnId: "accepted-turn" });

function admissionGate() {
  let resolve!: (accepted: boolean) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<boolean>((yes, no) => { resolve = yes; reject = no; });
  return { send: async () => ({ turnId: "early-turn", admission: promise }), resolve, reject };
}

async function fixture(trigger: "manual" | "schedule" | "startup" = "manual", onCommandAccepted?: CommandAccepted) {
  const dir = mkdtempSync(join(tmpdir(), "routine-command-"));
  const file = join(dir, "routines.json");
  let now = start;
  const turns: Array<Parameters<RoutineManagerOptions["startTurn"]>> = [];
  const options: RoutineManagerOptions = {
    file, now: () => now, botState: () => "ready", createTask: () => ({ threadId: attempt.threadId }),
    startTurn: async (...args) => { turns.push(args); }, onCommandAccepted,
  };
  const manager = new RoutineManager(options);
  let current = manager;
  onTestFinished(() => { current.close(); rmSync(dir, { recursive: true, force: true }); });
  const routine = manager.create({ name: "/standup", prompt: "/standup report /other", botId: attempt.botId, runOnStartup: trigger === "startup",
    schedule: { type: "interval", everyMinutes: 60, anchorAt: start } });
  if (trigger === "manual") manager.runNow(routine.id);
  if (trigger === "startup") manager.start();
  if (trigger === "schedule") now += 3_600_000;
  await manager.tick();
  return {
    manager, turns, id: turns[0]![6], file,
    disk() {
      const data: { runs: RoutineRun[] } = JSON.parse(readFileSync(file, "utf8"));
      return data.runs[0]!;
    },
    restart: () => { current.close(); current = new RoutineManager(options); return current; },
    advance: async () => { now += ROUTINE_RETRY_MS * 3; await current.tick(); },
  };
}

it.each(["manual", "schedule", "startup"] as const)("expands only the stored leading %s instruction, keeping the transcript intact", async (trigger) => {
  const h = await fixture(trigger);
  const [, , text, , source, , , command] = h.turns[0]!;
  expect(source).toBe(trigger);
  expect(command?.instruction).toBe("/standup report /other");
  const files = new Map([["standup", "standup.md"], ["other", "other.md"]]);
  const expanded = expandAutomationCommand(text, command!, skillCommandTurnText(command!.instruction, files, "", true));
  expect(expanded.match(/standup\.md/g)).toHaveLength(1);
  expect(expanded).not.toContain("other.md");
  expect(expanded).toContain("Request: report /other");
  expect(expanded).toMatch(/routine "\/standup"/i);
  expect(h.manager.findRun(h.id)?.prompt).toBe("/standup report /other");
});

it("resumes a command interrupted before adapter admission with its original, separate instruction", async () => {
  const h = await fixture();
  h.restart();
  await h.advance();
  expect(h.turns).toHaveLength(2);
  expect(h.turns[1]![7]).toEqual(h.turns[0]![7]);
  expect(h.turns[1]![2]).toContain("check what it did");
});

it("keeps an accepted but unfinished command out of an old scheduler and reconciles its usage once on restart", async () => {
  const events: string[] = [];
  const projected: unknown[] = [];
  const h = await fixture("manual", (_botId, _threadId, calls, event) => {
    events.push(event);
    if (events.length === 1) throw new Error("Projection interrupted");
    projected.push(...calls);
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => { log.mockRestore(); });
  await h.manager.sendCommand(h.id, attempt, accept);
  expect(h.manager.findRun(h.id)).toMatchObject({ status: "running" });
  expect(h.manager.findRun(h.id)).not.toHaveProperty("command");
  const stored = h.disk();
  expect(["queued", "running", "waiting"]).not.toContain(stored.status);
  expect(stored.command?.receipts[0]).toMatchObject({ status: "accepted", turnId: "accepted-turn" });
  const legacyFile = join(h.file + "-legacy", "routines.json");
  mkdirSync(h.file + "-legacy");
  const legacy: { runs: RoutineRun[] } = JSON.parse(readFileSync(h.file, "utf8"));
  for (const run of legacy.runs) delete run.command;
  writeFileSync(legacyFile, JSON.stringify(legacy));
  let now = start;
  const dispatch = vi.fn(async () => {});
  const old = new RoutineManager({ file: legacyFile, now: () => now, botState: () => "ready", createTask: () => ({ threadId: "other" }), startTurn: dispatch });
  now += ROUTINE_RETRY_MS * 3;
  await old.tick();
  old.close();
  expect(dispatch).not.toHaveBeenCalled();
  expect(h.restart().findRun(h.id)).toMatchObject({ status: "failed", error: expect.stringContaining("received this command") });
  h.restart();
  await h.advance();
  expect(events).toHaveLength(2);
  expect(events[1]).toBe(events[0]);
  expect(projected).toEqual([call]);
  expect(h.turns).toHaveLength(1);
});

/** routines.json as v0.1.242 saves it: each run whole, with fields it does not know, and beside them only the keys it knows. */
function savedByOlderVersion(file: string): void {
  const known = new Set(["version", "frozenResultsCleared", "routines", "runs", "routineRequestReceipts", "webhookRunReceipts", "startupLaunchId", "noStartOffsChecked", "ownerNotices", "holds"]);
  writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(readFileSync(file, "utf8"))).filter(([name]) => known.has(name)))));
}

it("leaves a run ended that an older version has shown as failed, says why, and still takes it up after a plain restart", async () => {
  const h = await fixture();
  expect(h.disk()).toMatchObject({ status: "failed" });
  expect(h.restart().findRun(h.id)).toMatchObject({ status: "queued" });
  savedByOlderVersion(h.file);
  const manager = h.restart(), ended = manager.findRun(h.id)!;
  expect(ended).toMatchObject({ status: "failed", error: expect.stringContaining("Run it again if you still need it") });
  expect(ended.finishedAt).toBeLessThanOrEqual(start);
  await h.advance();
  await h.advance();
  expect(h.turns).toHaveLength(1);
  // The routine itself still runs.
  manager.runNow(ended.routineId);
  await h.advance();
  expect(h.turns).toHaveLength(2);
});

it("tells of an older version from the run ledger too, when that version saved no run", async () => {
  const h = await fixture("schedule");
  h.manager.close();
  const saved = readFileSync(h.file, "utf8");
  // An older version opens the file: it knows neither the command nor what stands beside the list, and changes nothing but the ledger.
  const older: { runs: RoutineRun[]; openCommandRuns?: unknown } = JSON.parse(saved);
  for (const run of older.runs) delete run.command;
  delete older.openCommandRuns;
  writeFileSync(h.file, JSON.stringify(older));
  const dispatch = vi.fn(async () => {});
  const old = new RoutineManager({ file: h.file, now: () => start + 3_600_000, botState: () => "ready", createTask: () => ({ threadId: "other" }), startTurn: dispatch });
  old.close();
  writeFileSync(h.file, saved);
  expect(h.restart().findRun(h.id)).toMatchObject({ status: "failed", error: expect.stringContaining("Run it again") });
  await h.advance();
  expect(h.turns).toHaveLength(1);
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps a completed command run completed after a restart, though its occurrence is on record as over", async () => {
  const h = await fixture("schedule");
  await h.manager.sendCommand(h.id, attempt, accept);
  h.manager.handleRuntimeEvent({ type: "turn.completed", threadId: attempt.threadId, turnId: "accepted-turn", ok: true, stopReason: null, cost: null, eventId: "e", provider: "codex", createdAt: "" });
  expect(h.manager.findRun(h.id)?.status).toBe("completed");
  expect(h.restart().findRun(h.id)?.status).toBe("completed");
});

it("does not retry a failed job after the provider accepted its input", async () => {
  const h = await fixture();
  await h.manager.sendCommand(h.id, attempt, accept);
  h.manager.failThread(attempt.threadId, "engine crashed");
  await h.advance();
  expect(h.manager.findRun(h.id)?.status).toBe("failed");
  expect(h.turns).toHaveLength(1);
});

it("claims before I/O, excludes a competing generation and holds an interrupted claim as unknown", async () => {
  const h = await fixture();
  let saved = "";
  const competing = vi.fn(accept);
  await h.manager.sendCommand(h.id, attempt, async () => {
    saved = readFileSync(h.file, "utf8");
    await expect(h.manager.sendCommand(h.id, { ...attempt, generation: "other" }, competing)).rejects.toThrow("may have received");
    return accept();
  });
  expect(competing).not.toHaveBeenCalled();
  h.manager.close();
  writeFileSync(h.file, saved);
  expect(h.restart().findRun(h.id)).toMatchObject({ status: "failed", error: expect.stringContaining("may have received") });
  await h.advance();
  expect(h.turns).toHaveLength(1);
  expect(h.disk().command?.receipts[0]?.status).toBe("unknown");
});

it("never calls the adapter without a durable claim", async () => {
  const h = await fixture();
  renameSync(h.file, h.file + ".previous");
  mkdirSync(h.file);
  const send = vi.fn(accept);
  await expect(h.manager.sendCommand(h.id, attempt, send)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  rmSync(h.file, { recursive: true });
  renameSync(h.file + ".previous", h.file);
  await h.manager.sendCommand(h.id, { ...attempt, generation: "second" }, send);
  expect(send).toHaveBeenCalledOnce();
});

it("returns the turn ID before admission but projects Workshop only upon actual confirmation", async () => {
  const project = vi.fn();
  const h = await fixture("manual", project);
  const gate = admissionGate();
  const turn = await h.manager.sendCommand(h.id, attempt, gate.send);
  expect(turn.turnId).toBe("early-turn");
  expect(h.disk().command?.receipts[0]?.status).toBe("sending");
  expect(project).not.toHaveBeenCalled();
  gate.resolve(true);
  await setImmediate();
  expect(h.disk().command?.receipts[0]?.status).toBe("accepted");
  expect(project).toHaveBeenCalledExactlyOnceWith(attempt.botId, attempt.threadId, [call], expect.any(String));
  h.restart();
  await h.advance();
  expect(project).toHaveBeenCalledOnce();
  expect(h.turns).toHaveLength(1);
});

it.each(["signed out", "disconnect"])("does not rate or retry a turn ID without admission: %s", async (failure) => {
  const project = vi.fn();
  const h = await fixture("schedule", project);
  const gate = admissionGate();
  await h.manager.sendCommand(h.id, attempt, gate.send);
  if (failure === "signed out") gate.resolve(false);
  else gate.reject(new Error("connection lost"));
  await setImmediate();
  const item = h.disk().command?.receipts[0];
  expect(item?.status).toBe("unknown");
  expect(item?.calls).toBeUndefined();
  h.manager.failThread(attempt.threadId, failure);
  h.restart();
  await h.advance();
  expect(h.turns).toHaveLength(1);
  expect(project).not.toHaveBeenCalled();
});

it("ignores late admission from an obsolete host after recovery", async () => {
  const project = vi.fn();
  const h = await fixture("manual", project);
  const gate = admissionGate();
  await h.manager.sendCommand(h.id, attempt, gate.send);
  h.restart();
  gate.resolve(true);
  await h.advance();
  expect(h.disk().command?.receipts[0]?.status).toBe("unknown");
  expect(h.turns).toHaveLength(1);
  expect(project).not.toHaveBeenCalled();
});

it("keeps uncertain errors out of recovery and out of the rating ledger", async () => {
  const project = vi.fn();
  const h = await fixture("manual", project);
  await expect(h.manager.sendCommand(h.id, attempt, async () => { throw new Error("connection lost"); })).rejects.toThrow("connection lost");
  h.manager.failThread(attempt.threadId, "busy", { cause: "busy" });
  h.restart();
  await h.advance();
  expect(project).not.toHaveBeenCalled();
  expect(h.turns).toHaveLength(1);
});

it("allows a proven refusal to retry but never with another destination or revision", async () => {
  const project = vi.fn();
  const h = await fixture("manual", project);
  await expect(h.manager.sendCommand(h.id, attempt, async () => { throw new TurnNotStartedError("refusal", "not submitted"); })).rejects.toThrow("not submitted");
  const restarted = h.restart();
  await h.advance();
  const send = vi.fn(accept);
  const next = { ...attempt, generation: "second" };
  await expect(restarted.sendCommand(h.id, { ...next, destination: "route-two" }, send)).rejects.toThrow("changed");
  await expect(restarted.sendCommand(h.id, { ...next, revision: "replaced" }, send)).rejects.toThrow("changed");
  await restarted.sendCommand(h.id, next, send);
  expect(send).toHaveBeenCalledOnce();
  expect(project).toHaveBeenCalledExactlyOnceWith(attempt.botId, attempt.threadId, [call], expect.any(String));
});

it("does not resume an accepted workflow step but still permits a different step in the same run", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "workflow-command-"));
  const turns: WorkflowTurnOptions[] = [];
  function open() {
    let routines: RoutineManager;
    const host = createWorkflowHost({
      dataDir, routines: () => routines, routineHooks: () => null,
      store: { bot: () => ({ name: "Reporter" } as BotRecord), patchTask: () => null, taskByThread: () => undefined, projectBotForTask: () => null },
      chatModel: () => undefined, botState: () => "ready",
      startTurn: async (_botId, _text, opts) => { turns.push(opts); },
      reports: { postStep: () => {}, runSettled: () => {} }, emit: () => {},
    });
    routines = new RoutineManager({
      file: join(dataDir, "routines.json"), botState: () => "ready", createTask: () => ({ threadId: attempt.threadId }),
      workflowCopy: host.copyFor, startWorkflow: host.start, onRunChanged: host.routineRunChanged,
      startTurn: async () => { throw new Error("Expected a workflow."); },
    });
    return { host, routines, close() { routines.close(); host.close(); } };
  }
  let app = open();
  onTestFinished(() => { app.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const workflow = app.host.create({
    name: "Morning",
    steps: ["collect", "report"].map((id) => ({ id, kind: "bot", botId: attempt.botId, instruction: `/standup ${id}`, position: { x: 0, y: 0 } })),
    connections: [{ id: "next", from: "collect", to: "report" }],
  });
  const run = app.routines.enqueueWebhook({ webhookId: "hook", webhookName: "Morning", deliveryId: "one", receivedAt: start,
    workflowId: workflow.id, prompt: "/standup untrusted event", botId: attempt.botId, runOn: "seira" });
  await app.routines.tick();
  for (const stepId of ["collect", "report"]) {
    const turn = turns.at(-1)!;
    expect(turn.automationCommand).toEqual({ stepId, instruction: `/standup ${stepId}`, offset: 0 });
    await app.routines.sendCommand(turn.automationRunId, { ...attempt, stepId, generation: stepId }, async () => ({ turnId: stepId }));
    if (stepId === "collect") turn.onSettled({ ok: true, text: "/standup previous result" });
  }
  app.close();
  app = open();
  app.host.recover();
  await app.routines.tick();
  expect(turns).toHaveLength(2);
  expect(app.routines.findRun(run.id)).toMatchObject({ status: "failed", error: expect.stringContaining("received this command") });
  expect(app.host.run(run.id)?.stepRuns).toMatchObject([{ status: "done" }, { status: "failed" }]);
});

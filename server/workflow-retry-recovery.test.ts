import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

import { createWorkflowHost } from "./host/workflow-host.ts";
import { RoutineManager } from "./routines.ts";
import type { BotRecord } from "./store.ts";

const rows = JSON.stringify({ rows: [{ id: 1 }, { id: 2 }] });
const position = { x: 0, y: 0 };

it.each(["webhook", "routine"])("never restarts a %s batch from the beginning after a retry queue write", async (source) => {
  const dataDir = mkdtempSync(join(tmpdir(), "workflow-retry-"));
  const delivered: string[] = [];
  let refuseSecond = true;
  let stopAfterSave = false;
  function open() {
    let routines: RoutineManager;
    const host = createWorkflowHost({
      dataDir,
      store: {
        bot: () => ({ name: "Ana" } as BotRecord), patchTask: () => null,
        taskByThread: () => undefined, projectBotForTask: () => null,
      },
      routines: () => routines,
      routineHooks: () => null,
      starts: () => ({
        describe: (kind, id) => ({ kind, id, name: "Items", enabled: true, botId: "ana", prompt: "Items" }),
        rewriteEvents: async () => {}, unlinkEvents: async () => {},
      }),
      chatModel: () => undefined,
      botState: () => "ready",
      startTurn: async (_botId, _text, turn) => turn.onSettled({ ok: true, text: rows }),
      reports: {
        postStep: (_run, _step, text, written) => {
          if (refuseSecond && text === "Item 2") return written("");
          delivered.push(text);
          written(`receipt-${delivered.length}`);
        },
        runSettled: () => {},
      },
      emit: () => {},
    });
    routines = new RoutineManager({
      file: join(dataDir, "routines.json"),
      botState: () => "ready",
      createTask: (_botId, _title, run) => ({ threadId: `thread-${run!.id}` }),
      startTurn: async () => { throw new Error("Expected a workflow."); },
      workflowCopy: host.copyFor,
      startWorkflow: host.start,
      onRunChanged: host.routineRunChanged,
      emit: (frame) => {
        if (stopAfterSave && frame.kind === "routine.run") throw new Error("Stopped after the queue write.");
      },
    });
    return { host, routines, close() { routines.close(); host.close(); } };
  }

  let app = open();
  onTestFinished(() => {
    app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const workflow = app.host.create({
    name: "Items",
    steps: [
      source === "webhook" ? { id: "data", kind: "input", botId: "ana", position }
        : { id: "data", kind: "bot", botId: "ana", instruction: "List the items.", position },
      { id: "send", kind: "post", each: "rows", text: "Item {{id}}", position },
    ],
    connections: [{ id: "next", from: "data", to: "send" }],
  });
  const routine = source === "routine" ? app.routines.create({
    name: "Items", prompt: "Items", botId: "ana", workflowId: workflow.id, enabled: false,
    schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() },
  }) : null;
  const first = routine ? app.routines.runNow(routine.id)! : app.routines.enqueueWebhook({
    webhookId: "hook", webhookName: "Items", deliveryId: "first", receivedAt: Date.now(), botId: "ana",
    runOn: "seira", prompt: "Items", workflowId: workflow.id, workflowRoomId: null, workflowInput: rows,
  });
  await app.routines.tick();
  expect(app.host.run(first.id)?.status).toBe("failed");
  expect(delivered).toEqual(["Item 1"]);

  const retry = () => routine ? app.host.runAgain(first.id, "send", routine, workflow)
    : app.host.runAgainFromEvent(first.id, "send", "hook", workflow, "ana");
  refuseSecond = false;
  stopAfterSave = true;
  expect(retry).toThrow("Stopped after the queue write.");
  app.close();
  stopAfterSave = false;
  app = open();
  const retryRow = app.routines.listRuns().find((run) => run.status === "queued")!;
  expect(retryRow.workflowRetry).toEqual({ fromRunId: first.id, startStepId: "send" });
  expect(app.host.run(retryRow.id)).toBeNull();
  app.host.recover();
  await app.routines.tick();
  expect(app.routines.listRuns().find((run) => run.id === retryRow.id)?.status).toBe("failed");
  expect(app.host.run(retryRow.id)).toBeNull();
  expect(delivered).toEqual(["Item 1"]);

  const prepared = retry()!;
  app.close();
  app = open();
  app.host.recover();
  await app.routines.tick();
  expect(app.host.run(prepared.id)?.status).toBe("completed");
  expect(delivered).toEqual(["Item 1", "Item 2"]);
});

// What the server answers to the calls the companion sidecar forwards for a paired phone: it lists the workflows, opens
// one, starts a run from its routine, reads the run, runs a failed step again and changes the words of a step. It changes
// nothing else in a workflow. The sidecar's own route list is tested in companion/test/routes.test.ts.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-seira.ts";

it("lets a paired phone list, open, run and read a workflow, and change only its words", async () => {
  const owner = randomBytes(32).toString("base64url");
  const companion = randomBytes(32).toString("base64url");
  const realFetch = globalThis.fetch;
  const setupFetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => realFetch(input, {
    ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), "x-seira-desktop-owner": owner },
  }));
  let desktop: VerificationServer;
  try {
    desktop = await launchVerificationServer({ SEIRA_TEST_DESKTOP_OWNER_TOKEN: owner, SEIRA_TEST_DESKTOP_COMPANION_TOKEN: companion },
      undefined, undefined, undefined, undefined, { scripted: true });
  } finally { setupFetch.mockRestore(); }
  const { url, dataDir } = desktop.info;
  const call = async (headers: Record<string, string>, method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", ...headers }, signal: AbortSignal.timeout(30_000),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const host = (method: string, path: string, body?: unknown) => call({ origin: url, "x-seira-desktop-owner": owner }, method, path, body);
  const phone = (method: string, path: string, body?: unknown) =>
    call({ "x-seira-companion": "1", "x-seira-companion-device": "phone-test", "x-seira-companion-auth": companion }, method, path, body);
  const plan = (bots: Record<string, unknown>) => writeFileSync(join(dataDir, "room-plan.json"), JSON.stringify(bots));
  const ended = async (runId: string) => {
    await expect.poll(async () => (await phone("GET", `/api/workflow-runs/${runId}`)).body.run?.status, { timeout: 60_000 }).toMatch(/^(?:completed|failed)$/u);
    return (await phone("GET", `/api/workflow-runs/${runId}`)).body.run;
  };
  try {
    const scout = (await host("POST", "/api/bots", { name: "Scout" })).body.bot.id as string;
    const writer = (await host("POST", "/api/bots", { name: "Writer" })).body.bot.id as string;
    plan({ [scout]: { reply: "Alpha findings" }, [writer]: { script: [{ tool: "no_such_tool", args: {} }] } });
    const position = { x: 0, y: 0 };
    const graph = {
      name: "Findings",
      steps: [
        { id: "a", kind: "bot", botId: scout, instruction: "Collect the findings.", position },
        { id: "b", kind: "bot", botId: writer, instruction: "Write them up.", position },
      ],
      connections: [{ id: "c1", from: "a", to: "b" }],
    };
    const saved = (await host("POST", "/api/workflows", graph)).body.workflow;
    const { routine } = (await host("POST", "/api/routines", {
      name: "Findings run", botId: scout, workflowId: saved.id, prompt: "unused", schedule: { type: "daily", time: "09:00" }, enabled: false,
    })).body;

    expect((await phone("GET", "/api/workflows")).body.workflows).toContainEqual(saved);
    expect(await phone("GET", `/api/workflows/${saved.id}`)).toEqual({ status: 200, body: { workflow: saved } });
    expect((await phone("GET", "/api/workflows/gone")).status).toBe(404);

    const { run } = (await phone("POST", `/api/routines/${routine.id}/run`)).body;
    const failed = await ended(run.id);
    expect(failed.stepRuns.map((step: any) => [step.stepId, step.status])).toEqual([["a", "done"], ["b", "failed"]]);
    expect((await phone("GET", `/api/workflows/${saved.id}/runs`)).body.runs.map((item: any) => item.runId)).toEqual([run.id]);
    expect((await phone("POST", `/api/workflow-runs/${run.id}/steps/a/run-again`)).status).toBe(409);

    plan({ [scout]: { reply: "Alpha findings" }, [writer]: { reply: "Beta write-up" } });
    const again = await phone("POST", `/api/workflow-runs/${run.id}/steps/b/run-again`);
    expect(again.status).toBe(201);
    expect((await ended(again.body.run.id)).stepRuns.find((step: any) => step.stepId === "b")).toMatchObject({ status: "done", output: expect.stringContaining("Beta write-up") });

    for (const [method, path, body] of [
      ["POST", "/api/workflows", graph],
      ["PATCH", `/api/workflows/${saved.id}`, { ...graph, name: "Changed" }],
      ["DELETE", `/api/workflows/${saved.id}`, undefined],
      ["POST", `/api/workflows/${saved.id}/words`, { updatedAt: saved.updatedAt, steps: [{ id: "b", text: "Changed" }] }],
      ["POST", `/api/workflows/${saved.id}/switch`, { enabled: true }],
      ["GET", `/api/workflows/${saved.id}/proposal`, undefined],
    ] as const) {
      expect((await phone(method, path, body)).status, `${method} ${path}`).toBe(403);
    }
    expect((await host("GET", "/api/workflows")).body.workflows.filter((item: any) => !item.builtIn)).toEqual([saved]);

    const words = (body: unknown) => phone("PATCH", `/api/workflows/${saved.id}/words`, body);
    const change = { updatedAt: saved.updatedAt, steps: [{ id: "b", text: "Write them up in five lines." }] };
    expect(await words({ ...change, name: "Changed" })).toMatchObject({ status: 400, body: { code: "workflow_shape" } });
    const changed = await words(change);
    const { updatedAt } = changed.body.workflow;
    expect(changed).toEqual({ status: 200, body: { workflow: { ...saved, updatedAt, steps: [saved.steps[0], { ...saved.steps[1], instruction: "Write them up in five lines." }] } } });
    expect(updatedAt).toBeGreaterThan(saved.updatedAt);
    expect(await words(change)).toMatchObject({ status: 409, body: { code: "workflow_changed" } });
    expect((await host("GET", `/api/workflows/${saved.id}`)).body).toEqual(changed.body);
    expect((await host("GET", "/api/routines")).body.routines.find((item: any) => item.id === routine.id).prompt).toContain("Write them up in five lines.");
  } finally { await desktop.close(); }
}, 180_000);

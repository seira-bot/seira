// Work that only reads and drafts, on a real server with the fake Claude CLI and a fake AI over ACP: saving it for an AI that
// can't leave its own skills out is refused with what to choose, and an AI changed later says the same instead of working.
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-seira.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

let fixture: VerificationServer;
const access = "read-and-draft";
const models: Record<string, { instanceId: string; model: string }> = {};

async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { "content-type": "application/json", origin: fixture.info.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, undefined, ["customAcp"]);
  await vi.waitUntil(async () => {
    for (const { instanceId, models: offered } of (await api("GET", "/api/instances")).body.instances) if (offered?.default) models[instanceId] = { instanceId, model: offered.default };
    return models.claude && models.myAgent;
  }, { timeout: hostTimeout(20_000), interval: 200 });
}, hostTimeout(90_000));
afterAll(async () => { await fixture?.close(); });

it("refuses to save a routine or a step that only reads and drafts for an AI that shows its own skills", async () => {
  const { bot } = (await api("POST", "/api/bots", { name: "Reader" })).body;
  const useAi = async (instanceId: string) => expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: models[instanceId] })).status).toBe(200);
  const routine = { name: "Look only", prompt: "Draft a summary", botId: bot.id, schedule: { type: "daily", time: "03:00" }, enabled: false, runOn: "seira", access };
  const workflow = { name: "Look only", steps: [{ id: "look", kind: "bot", botId: bot.id, instruction: "Draft a summary", access, position: { x: 0, y: 0 } }], connections: [] };

  await useAi("myAgent");
  const refused = await api("POST", "/api/routines", routine);
  expect(refused).toMatchObject({ status: 400, body: { errorKey: "serverError.routine.readsOnly", error: expect.stringMatching(/only reads and drafts.*Choose Claude Code, Codex, pi or an API model/) } });
  expect(await api("POST", "/api/workflows", workflow)).toMatchObject({ status: 400, body: { code: "workflow_reads_only", stepId: "look", error: expect.stringMatching(/^Reader: this step only reads and drafts/) } });
  expect((await api("POST", "/api/routines", { ...routine, access: undefined })).status, "any other work is still saved").toBe(201);
  expect((await api("POST", "/api/workflows", { ...workflow, steps: workflow.steps.map((step) => ({ ...step, modelSelection: models.claude })) })).status).toBe(201);

  await useAi("claude");
  const { routine: saved } = (await api("POST", "/api/routines", routine)).body;
  await useAi("myAgent");
  const { run } = (await api("POST", `/api/routines/${saved.id}/run`)).body;
  await expect.poll(async () => (await api("GET", "/api/routines")).body.runs.find((one: { id: string }) => one.id === run.id), { timeout: hostTimeout(30_000) })
    .toMatchObject({ status: "failed", error: expect.stringMatching(/can't leave its own skills out of this turn, so nothing was sent\. Choose Claude Code/) });
}, hostTimeout(60_000));

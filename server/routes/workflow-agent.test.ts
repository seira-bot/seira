import { describe, expect, it } from "vitest";

import type { Workflow, WorkflowProposal, WorkflowRun } from "../../shared/workflows.ts";
import type { InternalTriggerContext } from "../app-trigger-host.ts";
import { createWorkflowAgentRoutes, type WorkflowAgentDeps } from "./workflow-agent.ts";
import { PASS, type RouteContext } from "./table.ts";

const scout = { id: "scout", name: "Scout", section: "" };
const ledger = { id: "ledger", name: "Ledger", section: "Ops" };
const peer = { id: "peer", name: "Peer", section: "" };
const bots = new Map([scout, ledger, peer].map((bot) => [bot.id, bot]));
const position = { x: 0, y: 0 };
const flow = (id: string, steps: Workflow["steps"]): Workflow => ({ id, name: `Flow ${id}`, createdAt: 1, updatedAt: 1, steps, connections: [] });
const botStep = (id: string, botId: string, instruction = "Do it") => ({ id, kind: "bot" as const, botId, instruction, position });

function harness(options: { guestDriven?: boolean; team?: boolean; outside?: boolean; expired?: boolean; saved?: Workflow[]; run?: WorkflowRun; shown?: (workflow: { steps?: unknown }) => boolean; reach?: string[] } = {}) {
  const created: unknown[] = [];
  const saved = options.saved ?? [];
  const proposals = new Map<string, WorkflowProposal>();
  const deps: WorkflowAgentDeps = {
    workflows: () => ({
      list: () => saved,
      get: (id) => saved.find((item) => item.id === id) ?? null,
      creator: () => "owner",
      proposal: (id) => proposals.get(id) ?? null,
      propose: (draft, samples, base, replaces) => {
        const workflow = base ?? flow("new", []);
        if (!base) saved.push(workflow);
        const proposal = { workflowId: workflow.id, baseUpdatedAt: workflow.updatedAt, draft, samples, createdAt: (replaces ?? 1) + 1 };
        proposals.set(workflow.id, proposal);
        return proposal;
      },
      run: (id) => options.run?.runId === id ? options.run : null,
      runs: () => options.run ? [options.run] : [],
      create: (input) => { created.push(input); return { ...input, id: "wf-new", createdAt: 1, updatedAt: 1 } as Workflow; },
    }),
    routines: () => ({ listRoutines: () => [] }),
    bot: (id) => bots.get(id) as never,
    reachableName: (_from, _thread, botId) => ((options.reach ?? ["scout", "ledger", "peer"]).includes(botId) ? bots.get(botId)?.name : undefined),
    shown: (workflow) => options.shown?.(workflow) ?? true,
    team: () => Boolean(options.team),
    creator: () => "owner",
  };
  const context = { from: scout, threadId: "t1", ownsThread: () => true, guestDriven: Boolean(options.guestDriven), outsideDriven: () => Boolean(options.outside), canCommit: () => !options.expired } as unknown as InternalTriggerContext;
  const handler = createWorkflowAgentRoutes(deps)(context);
  const call = async (method: "GET" | "POST", body?: unknown) => {
    let answer: { status: number; body: any } | undefined;
    const route = { req: {}, res: {}, url: new URL("http://x/api/internal/workflows"), path: "/api/internal/workflows", method,
      json: (_res: unknown, status: number, value: unknown) => { answer = { status, body: value }; return true; }, readBody: async () => body } as unknown as RouteContext;
    const outcome = await handler(route);
    expect(outcome).not.toBe(PASS);
    return answer!;
  };
  return { call, created, proposals };
}

describe("graph proposals", () => {
  const request = {
    action: "propose", name: "Route cases",
    steps: [
      { id: "source", kind: "input" },
      { id: "threshold", kind: "rule", field: "score", operator: "gte", value: 5 },
      { id: "high", kind: "post", text: "Priority {{score}}" },
      { id: "low", kind: "post", text: "Follow up" },
    ],
    connections: [
      { id: "first", from: "source", to: "threshold" },
      { from: "threshold", to: "low", branch: "no" },
      { from: "threshold", to: "high", branch: "yes" },
    ],
    samples: ['{"score":4}', '{"score":5}', '{}'],
  };

  it("simulates both paths without writing, then proposes a draft for review", async () => {
    const { call, proposals, created } = harness();
    const preview = await call("POST", { ...request, action: "simulate" });
    expect(preview.status).toBe(200);
    expect(preview.body.results.map((result: { after: { actions: string[] } }) => result.after.actions)).toEqual([["Follow up"], ["Priority 5"], ["Follow up"]]);
    expect(proposals.size).toBe(0);
    const staged = await call("POST", request);
    expect(staged.body).toMatchObject({ workflow_id: "new", if_updated_at: 1, proposal_created_at: 2 });
    expect(created).toEqual([]);
    expect((await call("GET")).body.workflows).toMatchObject([{ id: "new", pending: true }]);
    const read = await call("POST", { action: "read", workflow_id: "new" });
    expect(read.body.graph.steps).toEqual([]);
    expect(read.body.proposal.connections).toHaveLength(3);
    const edit = {
      action: "propose", workflow_id: "new", if_updated_at: 1,
      steps: [{ ...request.steps[1], value: 8 }],
    };
    expect((await call("POST", edit)).status).toBe(409);
    const next = await call("POST", { ...edit, proposal_created_at: 2 });
    expect(next.body.proposal_created_at).toBe(3);
    expect(next.body.results[1].after.actions).toEqual(["Follow up"]);
    expect(proposals.get("new")!.draft.connections).toEqual(read.body.proposal.connections);
    expect((await call("POST", { ...edit, proposal_created_at: 2 })).status).toBe(409);
  });

  it("removes credentials before it saves examples or previews actions", async () => {
    const { call, proposals } = harness();
    const result = await call("POST", {
      ...request, samples: ['{"score":5,"nested":{"password":"private"}}'],
      steps: [request.steps[0], request.steps[1], { ...request.steps[2], text: "{{nested.password}}" }, request.steps[3]],
    });
    expect(result.status).toBe(201);
    expect(result.body.results[0].after.actions).toEqual(["[redacted]"]);
    expect(JSON.parse(proposals.get("new")!.samples[0]!)).toEqual({ score: 5, nested: { password: "[redacted]" } });
  });

  it("retains access and positions, never applies an edit and stops at AI steps", async () => {
    const saved = flow("mix", [{ ...botStep("a", "scout"), access: "read-and-draft", position: { x: 111, y: 44 } }]);
    const { call, proposals } = harness({ saved: [saved] });
    const edit = { action: "propose", workflow_id: "mix", if_updated_at: 1, steps: [{ kind: "bot", id: "a", instruction: "Revised" }] };
    expect((await call("POST", { ...edit, if_updated_at: 9 })).status).toBe(409);
    const result = await call("POST", edit);
    expect(result.body.results[0].after).toMatchObject({ blockedAt: "a", actions: [] });
    expect(proposals.get("mix")!.draft.steps[0]).toMatchObject({ instruction: "Revised", access: "read-and-draft", position: { x: 111, y: 44 } });
    expect(saved.steps[0]).toMatchObject({ instruction: "Do it" });
  });

  it("previews Board tasks per item and preserves the destination on a template change", async () => {
    const { call, proposals } = harness();
    const steps = [{ id: "source", kind: "input" }, { id: "task", kind: "post", destination: "board", each: "rows", text: "Call {{name}}" }];
    const result = await call("POST", {
      action: "propose", name: "Follow up", samples: ['{"rows":[{"name":"Ana"},{"name":"Ben"}]}'],
      steps, connections: [{ from: "source", to: "task" }],
    });
    expect(result.body.results[0].after.actions).toEqual(["Board · Call Ana", "Board · Call Ben"]);
    const edit = await call("POST", {
      action: "propose", workflow_id: "new", if_updated_at: 1, proposal_created_at: 2,
      steps: [{ id: "task", kind: "post", text: "Write to {{name}}" }],
    });
    expect(edit.status).toBe(201);
    expect(proposals.get("new")?.draft.steps[1]).toMatchObject({ destination: "board", each: "rows", text: "Write to {{name}}" });
  });

  it("bounds the response without dropping examples or comparing truncated messages", async () => {
    const saved = flow("long", [
      { id: "source", kind: "input", botId: "scout", position },
      { id: "post", kind: "post", text: "x".repeat(260) + "a", each: "items", position },
    ]);
    saved.connections = [{ id: "edge", from: "source", to: "post" }];
    const { call } = harness({ saved: [saved] });
    const sample = JSON.stringify({ items: Array(20).fill("item") });
    const result = await call("POST", {
      action: "simulate", workflow_id: "long", samples: Array(20).fill(sample),
      steps: [{ id: "post", kind: "post", text: "x".repeat(260) + "b" }],
    });
    expect(result.status).toBe(200);
    expect(result.body.results).toHaveLength(20);
    expect(result.body.results[19]).toMatchObject({ changed: true, after: { truncated: true, actionCount: 20 } });
    expect(JSON.stringify(result.body).length).toBeLessThan(40_000);
  });

  it("copies both branches of a visible subflow and joins them to the next step", async () => {
    const saved: Workflow[] = [];
    const { call, proposals } = harness({ saved });
    await call("POST", request);
    const draft = proposals.get("new")!.draft;
    saved.push({ ...draft, id: "reusable", createdAt: 1, updatedAt: 2 });
    const after = await call("POST", {
      action: "simulate", samples: request.samples,
      steps: [{ id: "input", kind: "input" }, { id: "route", kind: "subflow", workflow_id: "reusable" }, { id: "end", kind: "post", text: "Done" }],
      connections: [{ from: "input", to: "route" }, { from: "route", to: "end" }],
    });
    expect(after.status).toBe(200);
    expect(after.body.results[0].after.actions).toEqual(["Follow up", "Done"]);
    expect(after.body.results[1].after.actions).toEqual(["Priority 5", "Done"]);
    const posted = draft.steps.filter((item) => item.kind === "post");
    expect(posted[0]?.position.y).toBe(posted[1]?.position.y);
    expect(posted[0]?.position.x).not.toBe(posted[1]?.position.x);
    expect(saved[1]?.steps).toHaveLength(4);
    const hidden = harness({ saved, shown: () => false });
    const denied = await hidden.call("POST", { action: "simulate", steps: [{ id: "route", kind: "subflow", workflow_id: "reusable" }] });
    expect(denied.status).toBe(400);
  });

  it("rejects forged authority, stale turns, unsupported steps and invalid connections", async () => {
    for (const options of [{ guestDriven: true }, { team: true }, { outside: true }, { expired: true }]) {
      const { call, proposals } = harness(options);
      expect((await call("POST", request)).status).toBe(options.expired ? 401 : 403);
      expect(proposals.size).toBe(0);
    }
    const { call, proposals } = harness();
    for (const patch of [
      { steps: [{ id: "source", kind: "input", bot_id: "peer" }] },
      { steps: [{ id: "source", kind: "bot", instruction: "x", access: "full" }] },
      { steps: [{ id: "source", kind: "unknown" }] },
      { steps: [request.steps[0], request.steps[0]] },
      { connections: [...request.connections, { from: "low", to: "source" }] },
      { connections: [{ from: "source", to: "gone" }] },
      { samples: ["a".repeat(4001)] },
      { action: "create" },
    ]) expect((await call("POST", { ...request, ...patch })).status).toBe(400);
    expect(proposals.size).toBe(0);
  });

  it("allows the input owner to find the graph and conceals other bots and hidden graphs", async () => {
    const own = flow("input", [{ id: "source", kind: "input", botId: "scout", position }]);
    const other = flow("peer", [botStep("a", "scout"), botStep("b", "peer")]);
    const { call } = harness({ saved: [own, other] });
    expect((await call("GET")).body.workflows[0].id).toBe("input");
    expect((await call("POST", { action: "read", workflow_id: "input" })).status).toBe(200);
    expect((await call("POST", { action: "read", workflow_id: "peer" })).status).toBe(404);
    const hidden = harness({ saved: [own], shown: () => false });
    expect((await hidden.call("POST", { action: "read", workflow_id: "input" })).status).toBe(404);
  });

  it("reports the failed step without event data, errors, output or credentials", async () => {
    const graph = flow("owner", [botStep("a", "scout")]);
    const run: WorkflowRun = {
      runId: "r", workflowId: graph.id, workflowName: graph.name, routineId: "routine", status: "failed", graph,
      botIds: ["scout"], startStepId: "a", threads: {}, createdAt: 1, updatedAt: 2, event: "private",
      stepRuns: [{ stepId: "a", status: "failed", error: "private", output: "private", errorCode: "turn_failed" }],
    };
    const { call } = harness({ saved: [graph], run });
    const answer = await call("POST", { action: "diagnose", run_id: "r", workflow_id: "owner" });
    expect(answer.body.failed_step).toMatchObject({ stepId: "a", errorCode: "turn_failed" });
    expect(answer.body.failed_step.why).toContain("could not finish");
    expect(JSON.stringify(answer.body)).not.toContain("private");
    expect((await call("POST", { action: "diagnose", run_id: "other", workflow_id: "owner" })).status).toBe(404);
  });
});

describe("workflow action=create for a bot", () => {
  it("saves a workflow of the caller's own steps", async () => {
    const { call, created } = harness();
    const answer = await call("POST", { name: "Daily", steps: [{ kind: "bot", instruction: "Collect" }, { kind: "post" }] });
    expect(answer.status).toBe(201);
    expect(created).toHaveLength(1);
  });

  it("refuses a step for a bot the caller reaches but may not manage, and saves nothing", async () => {
    const { call, created } = harness();
    const answer = await call("POST", { name: "Daily", steps: [{ kind: "bot", instruction: "Collect" }, { kind: "bot", bot_id: "ledger", instruction: "Write" }] });
    expect(answer.status).toBe(403);
    expect(answer.body.error).toContain("automations are set up by bots in its own department");
    expect(created).toEqual([]);
  });

  it("allows a step for a bot the caller manages", async () => {
    const { call, created } = harness();
    expect((await call("POST", { name: "Pair", steps: [{ kind: "bot", instruction: "A" }, { kind: "bot", bot_id: "peer", instruction: "B" }] })).status).toBe(201);
    expect(created).toHaveLength(1);
  });

  it("refuses on a Team Cloud", async () => {
    const { call, created } = harness({ team: true });
    expect((await call("POST", { name: "Daily", steps: [{ kind: "bot", instruction: "Collect" }] })).status).toBe(403);
    expect(created).toEqual([]);
  });
});

describe("trigger_info action=workflows", () => {
  const own = flow("own", [botStep("a", "scout", "Collect"), { id: "c", kind: "check", question: "Is it ready?", position }]);
  const withUnreachable = flow("hidden-q", [botStep("a", "scout"), { id: "c", kind: "check", question: "Secret question?", position }, botStep("b", "ledger")]);

  it("refuses a turn a guest drives", async () => {
    const answer = await harness({ guestDriven: true, saved: [own] }).call("GET");
    expect(answer.status).toBe(403);
  });

  it("leaves out a workflow the person behind the turn cannot see", async () => {
    const answer = await harness({ saved: [own, withUnreachable], shown: (workflow) => workflow !== withUnreachable }).call("GET");
    expect(answer.body.workflows.map((one: { id: string }) => one.id)).toEqual(["own"]);
  });

  it("hides a check's question when a step belongs to a bot this turn cannot reach", async () => {
    const answer = await harness({ saved: [own, withUnreachable], reach: ["scout"] }).call("GET");
    const byId = Object.fromEntries(answer.body.workflows.map((one: { id: string; steps: Array<{ kind: string; question?: string }> }) => [one.id, one]));
    expect(byId.own.steps.find((step: { kind: string }) => step.kind === "check").question).toBe("Is it ready?");
    expect(byId["hidden-q"].steps.find((step: { kind: string }) => step.kind === "check")).toEqual({ kind: "check" });
  });
});

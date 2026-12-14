import type { Workflow, WorkflowStepErrorCode } from "../../shared/workflows.ts";
import { ruleExamples } from "../../shared/workflow-examples.ts";
import { workflowInputText } from "../../shared/workflow-input.ts";
import type { InternalTriggerContext } from "../app-trigger-host.ts";
import type { WorkflowHost } from "../host/workflow-host.ts";
import type { RosterMember } from "../peer-roster.ts";
import type { Routine, RoutineManager } from "../routines.ts";
import { CANNOT_SET_UP_FOR, triggerTarget } from "../trigger-tools.ts";
import { canManage } from "../peer-roster.ts";
import { redactSecretsInText } from "../redact.ts";
import { agentGraph, compareGraph, describeGraph, graphRequest, ownGraph } from "../workflows/agent-graph.ts";
import { agentWorkflows, sequentialWorkflow, TEAM_WORKFLOW_REFUSAL } from "../workflows/agent-tools.ts";
import { problemBody, runnableProblem, validateWorkflowInput } from "../workflows/validate.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

const GUEST_REFUSAL = "Only the Cloud's owner can make workflows. Tell the person to ask from their own conversation.";
const READ_GUEST_REFUSAL = "Only the Cloud's owner can read workflows. Tell the person to ask from their own conversation.";
const ROUTE = "/api/internal/workflows";
const RUN_REASONS: Record<WorkflowStepErrorCode, string> = {
  delivery_failed: "Delivery failed. Check the destination, permissions, message length and item count.",
  bot_missing: "The bot is unavailable. Check which bot owns this step.",
  bot_busy_too_long: "The bot stayed busy until the wait limit.",
  turn_failed: "The bot could not finish its turn. Check the run in Workflows.",
  needs_person: "The bot needs a reply from the person in the chat.",
  check_unclear: "The check has no clear yes or no decision.",
  restart_cut: "A restart interrupted the step.",
  run_stopped: "The run stopped before the step finished.",
  run_limit: "The run reached its time limit.",
};

export interface WorkflowAgentDeps {
  workflows(): Pick<WorkflowHost, "list" | "create" | "creator" | "get" | "proposal" | "propose" | "run" | "runs"> | null;
  routines(): Pick<RoutineManager, "listRoutines"> & Partial<Pick<RoutineManager, "listRuns">> | null;
  bot(id: string): InternalTriggerContext["from"] | null | undefined;
  /** The name of a bot this turn's bot may reach, itself included; undefined for any other. */
  reachableName(from: RosterMember, threadId: string, botId: string): string | undefined;
  /** Whether the person behind this turn may see the workflow (the Workflows page rule). */
  shown(workflow: { steps?: unknown }, threadId: string): boolean;
  /** True on a Team Cloud, where people draw and link workflows themselves. */
  team(): boolean;
  /** Who a workflow made by this bot is recorded under. */
  creator(): string | undefined;
}

export function createWorkflowAgentRoutes(deps: WorkflowAgentDeps): (context: InternalTriggerContext) => RouteHandler {
  return (context) => async ({ req, res, url, path, method, json, readBody }: RouteContext) => {
    if (path !== ROUTE || (method !== "GET" && method !== "POST")) return PASS;
    const host = deps.workflows();
    if (!host) return json(res, 503, { error: "Workflows are unavailable." });
    if (method === "GET") {
      if (!context.ownsThread(context.from.id, context.threadId)) return json(res, 403, { error: "source conversation does not belong to sender" });
      if (context.guestDriven) return json(res, 403, { error: READ_GUEST_REFUSAL });
      const target = triggerTarget(context.from, url.searchParams.get("forBotId") ?? undefined, (id) => deps.bot(id));
      if ("error" in target) return json(res, target.status, { error: target.error });
      const ownerId = target.forBot?.botId ?? context.from.id;
      const routines = (deps.routines()?.listRoutines() ?? []).filter((routine: Routine) => context.routineShown?.(routine) ?? true);
      const listed = host.list().filter((workflow) => deps.shown(workflow, context.threadId));
      const workflows = agentWorkflows(listed, {
        botId: ownerId,
        botName: (id) => deps.reachableName(context.from, context.threadId, id) ?? (id === ownerId ? deps.bot(id)?.name : undefined),
        routines,
      });
      const pending = listed.flatMap((workflow) => {
        if (workflow.steps.length || ownerId !== context.from.id || deps.team() || context.outsideDriven()) return [];
        const proposal = host.proposal(workflow.id);
        if (!proposal || proposal.workflowId !== workflow.id || proposal.baseUpdatedAt !== workflow.updatedAt
          || !ownGraph(proposal.draft, ownerId) || !deps.shown(proposal.draft, context.threadId)) return [];
        return [{ id: workflow.id, name: redactSecretsInText(workflow.name), pending: true, if_updated_at: workflow.updatedAt }];
      });
      return json(res, 200, { workflows: [...workflows, ...pending].slice(0, 50) });
    }
    if (!context.ownsThread(context.from.id, context.threadId)) return json(res, 403, { error: "source conversation does not belong to sender" });
    if (deps.team()) return json(res, 403, { error: TEAM_WORKFLOW_REFUSAL });
    if (context.guestDriven) return json(res, 403, { error: GUEST_REFUSAL });
    const body = await readBody(req) as Record<string, unknown> | null;
    if (body?.action !== undefined && body.action !== "create") {
      if (context.outsideDriven()) return json(res, 403, { error: "Use a direct conversation to review workflows." });
      if (!context.canCommit()) return json(res, 401, { error: "The requesting turn ended." });
      const parsed = graphRequest.safeParse(body);
      if (!parsed.success) return json(res, 400, { error: "Invalid workflow request. Check " + parsed.error.issues[0]!.path.join(".") + "." });
      const args = parsed.data;
      const owner = context.from.id;
      const current = args.workflow_id ? host.get(args.workflow_id) : null;
      const pending = current && host.proposal(current.id);
      const hidden = () => json(res, 404, { error: "No such workflow." });
      const stale = () => json(res, 409, { error: "The workflow or proposal changed. Call workflow action=read before you edit it." });
      if (args.workflow_id && !current) return hidden();
      if (current) {
        if (!deps.shown(current, context.threadId)) return hidden();
        if (current.steps.length ? !ownGraph(current, owner) : !pending && host.creator(current.id) !== deps.creator()) return hidden();
        if (pending && (pending.workflowId !== current.id || !ownGraph(pending.draft, owner) || !deps.shown(pending.draft, context.threadId))) return hidden();
      }
      if (args.action === "read") {
        if (!current) return hidden();
        return json(res, 200, {
          workflow_id: current.id, if_updated_at: current.updatedAt, graph: describeGraph(current),
          proposal_created_at: pending?.createdAt,
          proposal: pending && (pending.baseUpdatedAt === current.updatedAt ? describeGraph(pending.draft) : { stale: true }),
        });
      }
      if (args.action === "diagnose") {
        if (!current) return hidden();
        const run = args.run_id ? host.run(args.run_id) : host.runs(current.id, 1)[0];
        const origin = run && deps.routines()?.listRuns?.().find((candidate) => candidate.id === run.runId);
        if (!run || run.workflowId !== current.id || !ownGraph(run.graph, owner) || !deps.shown(run.graph, context.threadId)
          || (context.runShown && (!origin || !context.runShown(origin)))) return json(res, 404, { error: "No visible run." });
        const steps = run.stepRuns.map(({ stepId, status, answer, errorCode, fromStepId, attempts }) => {
          const step = run.graph.steps.find((candidate) => candidate.id === stepId);
          return {
            stepId, kind: step?.kind, fromStepId, status, answer, errorCode, attempts, why: errorCode && RUN_REASONS[errorCode],
            ...(step?.kind === "rule" ? { field: redactSecretsInText(step.field), operator: step.operator } : {}),
          };
        });
        return json(res, 200, { run_id: run.runId, status: run.status, steps, failed_step: steps.find((item) => item.status === "failed") });
      }
      if (args.action === "propose" && !current && !args.name?.trim()) return json(res, 400, { error: "Name the proposed workflow." });
      if (args.action === "propose" && (args.if_updated_at !== current?.updatedAt || args.proposal_created_at !== pending?.createdAt)) return stale();
      if (args.proposal_created_at !== undefined && args.proposal_created_at !== pending?.createdAt) return stale();
      const previous = pending && pending.baseUpdatedAt === current?.updatedAt ? pending : null;
      const built = agentGraph(args, owner, previous?.draft ?? current, { botName: (id) => deps.reachableName(context.from, context.threadId, id) }, (id) => {
        const source = host.get(id);
        return source && deps.shown(source, context.threadId) ? source : null;
      });
      if (!built.draft) return json(res, 400, { error: built.error });
      if (!ownGraph(built.draft, owner) || !deps.shown(built.draft, context.threadId)) return hidden();
      const samples: string[] = [];
      for (const input of args.samples ?? previous?.samples ?? ruleExamples(built.draft)) {
        const clean = workflowInputText(input);
        if (clean === null) return json(res, 400, { error: "Use smaller samples with fewer nested fields." });
        samples.push(clean);
      }
      const results = compareGraph(current, built.draft, samples);
      if (args.action === "simulate") return json(res, 200, { results });
      const proposal = host.propose(built.draft, samples, current, args.proposal_created_at, deps.creator());
      if (!proposal) return stale();
      return json(res, 201, { workflow_id: proposal.workflowId, if_updated_at: proposal.baseUpdatedAt, proposal_created_at: proposal.createdAt, results });
    }
    if (body?.connections || body?.workflow_id) return json(res, 400, { error: "Use action=propose for a connected graph or an edit." });
    const built = sequentialWorkflow({ name: body?.name, steps: body?.steps }, context.from.id);
    if (!built.ok) return json(res, 400, { error: built.error });
    for (const step of built.input.steps) {
      if (step.kind !== "bot" || step.botId === context.from.id) continue;
      const target = deps.reachableName(context.from, context.threadId, step.botId) === undefined ? undefined : deps.bot(step.botId);
      if (!target) return json(res, 404, { error: "no bot with that bot_id — call list_bots and copy the exact id from the result" });
      if (!canManage(context.from, target)) return json(res, 403, { error: CANNOT_SET_UP_FOR });
    }
    const botName = (id: string) => deps.reachableName(context.from, context.threadId, id);
    const checked = validateWorkflowInput(built.input, { botName });
    if (!checked.ok) return json(res, 400, problemBody(checked.problems));
    const problem = runnableProblem(checked.value, { botName });
    if (problem) return json(res, 400, problemBody([problem]));
    if (!context.canCommit()) return json(res, 401, { error: "The requesting turn ended before this workflow could be saved" });
    const workflow: Workflow = host.create(checked.value, deps.creator());
    return json(res, 201, { workflow: { id: workflow.id, name: workflow.name, steps: workflow.steps.length } });
  };
}

import type { MemberRoutines } from "../host/member-routines.ts";
import { WORKFLOW_LIMITS, WORKFLOW_RUN_BOT, type Workflow, type WorkflowInput, type WorkflowRun, type WorkflowRunUpdate } from "../../shared/workflows.ts";
import { routineVisible, workflowRunVisible, workflowVisible, type VisibleSet } from "../bot-visibility.ts";
import type { WorkflowHost } from "../host/workflow-host.ts";
import type { WorkflowStarts } from "../host/workflow-starts.ts";
import { WORKFLOW_ROUTINE_REFUSAL, type WorkflowRoutineEdits } from "../host/workflow-routine-edits.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import type { Routine, RoutineManager } from "../routines.ts";
import { isPublicError, publicErrorBody } from "../public-error.ts";
import { workflowCopy } from "../workflows/routine-link.ts";
import { problemBody, validateWorkflowInput, type WorkflowFacts } from "../workflows/validate.ts";
import { workflowWithWords } from "../workflows/words.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { PlaceLostError } from "../place-lost.ts";

export interface WorkflowRoutesDeps {
  visible(auth: RequestAuth): VisibleSet;
  botName(botId: string): string | undefined;
  hidesOwnSkills: NonNullable<WorkflowFacts["hidesOwnSkills"]>;
  workflows(): WorkflowHost | null;
  routines(): Pick<RoutineManager, "listRoutines" | "update"> | null;
  starts(): WorkflowStarts | null;
  routineEdits: WorkflowRoutineEdits;
  /** Who wrote the steps, on a server users sign in to. */
  writers?: Pick<MemberRoutines, "workflowSaved" | "workflowRemoved" | "wordsMoved">;
  /** Why this person may not do this much with these bots (Team Cloud levels); null when they may. */
  botsRefusal(auth: RequestAuth, botIds: readonly string[], needed: "chat" | "edit"): string | null;
  /** What this person needs on the bots of a routine they save: "chat" on their own or a new one, else "edit". */
  routineNeeds(auth: RequestAuth, routineId: string | undefined): "chat" | "edit";
  /** Only the owner sees and changes a workflow that Seira keeps for a setting. */
  isOwner?(auth: RequestAuth): boolean;
}

const RUNS_DEFAULT = 20;
const RUNS_MAX = 50;
const BUILT_IN_DELETE = "Seira keeps this workflow for run reviews. Turn their causes off in Settings → You and your bots → Run reviews.";
const BOARD_ADMIN = "Only the owner or an admin can change or run workflows that create Board tasks.";
const usesBoard = (graph?: Pick<Workflow, "steps"> | null) => graph?.steps.some((step) => step.kind === "post" && step.destination === "board") ?? false;

const withoutGraph = ({ graph: _graph, ...update }: WorkflowRun): WorkflowRunUpdate => update;

export function workflowBotIds(steps: unknown): string[] {
  if (!Array.isArray(steps)) return [];
  const ids = steps.flatMap((step: { kind?: unknown; botId?: unknown } | null) =>
    (step?.kind === "bot" || step?.kind === "input") && typeof step.botId === "string" && step.botId !== WORKFLOW_RUN_BOT ? [step.botId] : []);
  return [...new Set(ids)];
}

/** For the routine save: a person who may not edit the bots of the workflow a routine links to, or the one it links to now, may not link it. */
export function workflowLinkRefusal(body: unknown, existing: Routine | undefined, auth: RequestAuth, workflows: WorkflowHost | null, deps: Pick<WorkflowRoutesDeps, "botsRefusal" | "routineNeeds">): string | null {
  const { workflowId } = body && typeof body === "object" ? body as { workflowId?: unknown } : {};
  const next = typeof workflowId === "string" ? workflows?.get(workflowId) : null;
  if (!ownerOrAdmin(auth) && (usesBoard(next) || (existing?.workflowId && usesBoard(workflows?.get(existing.workflowId))))) return BOARD_ADMIN;
  const old = existing?.workflowId !== undefined && workflowId !== undefined ? existing.workflowBotIds ?? [] : [];
  const bots = [...old, ...workflowBotIds(next?.steps)];
  return bots.length ? deps.botsRefusal(auth, bots, deps.routineNeeds(auth, existing?.id)) : null;
}

/** For a webhook or app trigger save: a person who may not see or edit the bots of the workflow it links to, or the one it runs now, may not change the link. */
export function startLinkRefusal(
  body: unknown,
  current: string | undefined,
  auth: RequestAuth,
  workflows: WorkflowHost | null,
  visible: VisibleSet,
  deps: Pick<WorkflowRoutesDeps, "botsRefusal">,
): { status: number; error: string } | null {
  const { workflowId } = body && typeof body === "object" ? body as { workflowId?: unknown } : {};
  const next = typeof workflowId === "string" ? workflows?.get(workflowId) : null;
  if (typeof workflowId === "string" && workflowId && !next) return { status: 404, error: "no such workflow" };
  const old = current === undefined ? null : workflows?.get(current);
  if (current && !old && !visible.everything) return { status: 404, error: "no such workflow" };
  if ((next && !workflowVisible(next, visible)) || (old && !workflowVisible(old, visible))) return { status: 404, error: "no such workflow" };
  if (!ownerOrAdmin(auth) && (usesBoard(next) || usesBoard(old))) return { status: 403, error: BOARD_ADMIN };
  const bots = [...workflowBotIds(old?.steps), ...workflowBotIds(next?.steps)];
  const short = bots.length ? deps.botsRefusal(auth, bots, current === undefined ? "chat" : "edit") : null;
  return short ? { status: 403, error: short } : null;
}

function hiddenBot(steps: unknown, visible: VisibleSet, botName: (botId: string) => string | undefined): boolean {
  if (visible.everything || !Array.isArray(steps)) return false;
  return workflowBotIds(steps).some((botId) => botName(botId) !== undefined && !visible.bot(botId));
}

/** For the routine save check: a workflow the person may not see is "no such workflow". */
export function workflowTargetHidden(body: unknown, visible: VisibleSet, workflows: WorkflowHost | null): string | null {
  if (visible.everything || !body || typeof body !== "object") return null;
  const { workflowId } = body as { workflowId?: unknown };
  if (typeof workflowId !== "string" || !workflowId) return null;
  if (!workflows) return null;
  const workflow = workflows.get(workflowId);
  return workflow && workflowVisible(workflow, visible) ? null : "no such workflow";
}

export function createWorkflowRoutes(deps: WorkflowRoutesDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    const again = /^\/api\/workflow-runs\/([\w-]+)\/steps\/([\w-]+)\/run-again$/.exec(path);
    const runMatch = /^\/api\/workflow-runs\/([\w-]+)$/.exec(path);
    const runsMatch = /^\/api\/workflows\/([\w-]+)\/runs$/.exec(path);
    const oneMatch = /^\/api\/workflows\/([\w-]+)(\/proposal|\/words)?$/.exec(path);
    const switchMatch = /^\/api\/workflows\/([\w-]+)\/switch$/.exec(path);
    if (path !== "/api/workflows" && path !== "/api/workflows/from-start" && !again && !runMatch && !runsMatch && !oneMatch && !switchMatch) return PASS;
    const host = deps.workflows();
    if (!host) return json(res, 503, { error: "Workflows are unavailable." });
    const visible = deps.visible(auth);
    const owner = deps.isOwner?.(auth) ?? false;
    const listed = (workflow: Workflow) => (workflow.builtIn ? owner : workflowVisible(workflow, visible));
    const shown = (id: string): Workflow | null => {
      const workflow = host.get(id);
      return workflow && listed(workflow) ? workflow : null;
    };

    const linkedTo = (workflowId: string) => deps.routines()?.listRoutines().filter((routine) => routine.workflowId === workflowId) ?? [];
    const refused = (linked: readonly Routine[]) => linked.some((routine) => deps.routineEdits.refusal(auth, routine) !== null);
    const ADMIN_ONLY = "Only an admin can change an automation that a webhook or app starts.";
    const shownName = (id: string) => (visible.bot(id) ? deps.botName(id) : undefined);
    const eventsOf = (workflowId: string) => deps.starts()?.list(workflowId).filter((start) => start.kind !== "routine") ?? [];
    const stale = () => json(res, 409, { error: "This workflow changed. Reload it and try again.", code: "workflow_changed" });
    const needsFor = (workflow: Workflow, linked: readonly Routine[]) =>
      eventsOf(workflow.id).length === 0 && host.creator(workflow.id) === deps.routineEdits.writer(auth) && linked.every((routine) => deps.routineNeeds(auth, routine.id) === "chat") ? "chat" : "edit";
    const routineBots = (linked: readonly Routine[], workflowId = "") =>
      [...linked.flatMap((routine) => [routine.botId, ...(routine.workflowBotIds ?? [])]), ...eventsOf(workflowId).map((start) => start.botId)];
    const save = (body: unknown, current: Workflow | null, write: (input: WorkflowInput) => Workflow | null, status: number, linked: readonly Routine[] = []) => {
      const checked = validateWorkflowInput(body, { botName: shownName, hidesOwnSkills: deps.hidesOwnSkills, ...(current?.builtIn ? { builtIn: current.builtIn } : {}) });
      if (!checked.ok) return json(res, 400, problemBody(checked.problems));
      if (hiddenBot(checked.value.steps, visible, deps.botName)) return json(res, 404, { error: "no such bot" });
      if (usesBoard(checked.value) && !ownerOrAdmin(auth)) return json(res, 403, { error: BOARD_ADMIN });
      const needed = current ? needsFor(current, linked) : "chat";
      const short = deps.botsRefusal(auth, [...workflowBotIds(current?.steps), ...workflowBotIds(checked.value.steps), ...routineBots(linked, current?.id)], needed);
      if (short) return json(res, 403, { error: short });
      if (current && checked.value.ifUpdatedAt !== undefined && checked.value.ifUpdatedAt !== current.updatedAt) return stale();
      if (checked.value.proposalCreatedAt !== undefined) {
        if (!current || checked.value.ifUpdatedAt === undefined) return stale();
        const proposal = host.proposal(current.id);
        if (!proposal || proposal.createdAt !== checked.value.proposalCreatedAt || proposal.baseUpdatedAt !== current.updatedAt) return stale();
        if (proposal.workflowId !== current.id || !workflowVisible(proposal.draft, visible)) return json(res, 404, { error: "no such workflow" });
        if (usesBoard(proposal.draft) && !ownerOrAdmin(auth)) return json(res, 403, { error: BOARD_ADMIN });
        const denied = deps.botsRefusal(auth, workflowBotIds(proposal.draft.steps), needed);
        if (denied) return json(res, 403, { error: denied });
      }
      if (current) checked.value.ifUpdatedAt = current.updatedAt;
      const saved = write(checked.value);
      if (!saved && current && host.get(current.id)) return stale();
      return saved ? json(res, status, { workflow: saved }) : json(res, 404, { error: "no such workflow" });
    };

    if (path === "/api/workflows") {
      if (method === "GET") return json(res, 200, { workflows: host.list().filter(listed) });
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      return save(await readBody(req), null, (input) => {
        const created = host.create(input, deps.routineEdits.writer(auth));
        deps.writers?.workflowSaved(auth, undefined, created);
        return created;
      }, 201);
    }

    if (path === "/api/workflows/from-start") {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      const asked = await readBody(req);
      const { kind, id } = asked && typeof asked === "object" ? asked as { kind?: unknown; id?: unknown } : {};
      const starts = deps.starts();
      if (!starts) return json(res, 503, { error: "Workflows are unavailable." });
      if ((kind !== "routine" && kind !== "webhook" && kind !== "app") || typeof id !== "string") return json(res, 400, { error: "Choose what to turn into steps." });
      if (kind !== "routine" && !ownerOrAdmin(auth)) return json(res, 403, { error: "Only an admin can change this." });
      const info = starts.describe(kind, id);
      if (!info || (info.routine ? !routineVisible(info.routine, visible) : !visible.bot(info.botId))) return json(res, 404, { error: "no such automation" });
      if (info.routine) {
        const noEdit = deps.routineEdits.refusal(auth, info.routine);
        if (noEdit) return json(res, 403, { error: noEdit });
      }
      const short = deps.botsRefusal(auth, [info.botId], info.routine ? deps.routineNeeds(auth, info.routine.id) : "edit");
      if (short) return json(res, 403, { error: short });
      if (info.workflowId !== undefined) return json(res, 409, { error: "This already runs steps." });
      const instruction = info.prompt.trim();
      if (!instruction) return json(res, 409, { error: "Write what the bot should do first." });
      const checked = validateWorkflowInput({
        name: info.name.trim().slice(0, WORKFLOW_LIMITS.name) || "Steps",
        steps: [{ id: "step-1", kind: "bot", botId: info.botId, instruction: instruction.slice(0, WORKFLOW_LIMITS.instruction), position: { x: 0, y: 0 } }],
        connections: [],
      }, { botName: shownName });
      if (!checked.ok) return json(res, 400, problemBody(checked.problems));
      const created = host.create(checked.value, deps.routineEdits.writer(auth));
      try {
        if (info.routine) {
          const routines = deps.routines();
          const linked = deps.routineEdits.edit(auth, [info.routine], () => routines?.update(info.routine!.id, { workflowId: created.id }));
          if (!linked) throw new Error("no such automation");
        } else if (kind !== "routine") await starts.linkEvent(kind, id, created.id);
      } catch (error) {
        host.remove(created.id);
        return json(res, 409, publicErrorBody(error, "turn an automation into steps", "This could not be turned into steps."));
      }
      deps.writers?.wordsMoved(auth, id, created.id);
      return json(res, 201, { workflow: host.get(created.id) ?? created, start: starts.list(created.id).find((start) => start.kind === kind && start.id === id) ?? null });
    }

    if (switchMatch) {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      const asked = await readBody(req);
      const workflow = shown(switchMatch[1]!);
      if (!workflow) return json(res, 404, { error: "no such workflow" });
      if (usesBoard(workflow) && !ownerOrAdmin(auth)) return json(res, 403, { error: BOARD_ADMIN });
      const starts = deps.starts();
      if (!starts) return json(res, 503, { error: "Workflows are unavailable." });
      const enabled = asked && typeof asked === "object" ? (asked as { enabled?: unknown }).enabled : undefined;
      if (typeof enabled !== "boolean") return json(res, 400, { error: "Say whether to turn it on or off." });
      if (starts.list(workflow.id).length === 0) return json(res, 409, { error: "Choose what starts it first." });
      if (eventsOf(workflow.id).length > 0 && !ownerOrAdmin(auth)) return json(res, 403, { error: ADMIN_ONLY });
      const linked = linkedTo(workflow.id);
      if (refused(linked)) return json(res, 403, { error: WORKFLOW_ROUTINE_REFUSAL });
      const short = deps.botsRefusal(auth, [...workflowBotIds(workflow.steps), ...routineBots(linked, workflow.id)], needsFor(workflow, linked));
      if (short) return json(res, 403, { error: short });
      const blocked = starts.switchRefusal(workflow.id, enabled);
      if (blocked) return json(res, 409, { error: blocked });
      const before = starts.list(workflow.id);
      try {
        deps.routineEdits.edit(auth, linked, () => starts.setRoutinesEnabled(workflow.id, enabled));
        await starts.setEventsEnabled(workflow.id, enabled);
      } catch (error) {
        deps.routineEdits.edit(auth, linked, () => starts.restoreRoutines(before));
        await starts.restoreEvents(before);
        return json(res, 409, publicErrorBody(error, "switch an automation", "This could not be switched."));
      }
      return json(res, 200, { starts: starts.list(workflow.id) });
    }

    if (oneMatch) {
      const review = oneMatch[2] === "/proposal";
      const words = oneMatch[2] === "/words";
      if (words && method !== "PATCH") return json(res, 405, { error: "method not allowed" });
      if (review && method !== "GET" && method !== "DELETE") return json(res, 405, { error: "method not allowed" });
      const before = shown(oneMatch[1]!);
      if (!before) return json(res, 404, { error: "no such workflow" });
      const body = method === "PATCH" ? await readBody(req) : null;
      const workflow = method === "PATCH" ? shown(before.id) : before;
      if (!workflow) return json(res, 404, { error: "no such workflow" });
      if (before.updatedAt !== workflow.updatedAt) return stale();
      const proposal = review ? host.proposal(workflow.id) : null;
      if (proposal && (proposal.workflowId !== workflow.id || !workflowVisible(proposal.draft, visible))) return json(res, 404, { error: "no such workflow" });
      if (review && method === "GET" && proposal && proposal.baseUpdatedAt !== workflow.updatedAt) {
        const { name, steps, connections, manual } = workflow;
        return json(res, 200, { proposal: { ...proposal, draft: { name, steps, connections, manual }, samples: [] } });
      }
      if (review && method === "GET") return json(res, 200, { proposal });
      if (method === "GET") return json(res, 200, { workflow });
      if ((usesBoard(workflow) || usesBoard(proposal?.draft)) && !ownerOrAdmin(auth)) return json(res, 403, { error: BOARD_ADMIN });
      if (method !== "DELETE" && method !== "PATCH") return json(res, 405, { error: "method not allowed" });
      if (eventsOf(workflow.id).length > 0 && !ownerOrAdmin(auth)) return json(res, 403, { error: ADMIN_ONLY });
      const linked = linkedTo(workflow.id);
      if (refused(linked)) return json(res, 403, { error: WORKFLOW_ROUTINE_REFUSAL });
      if (method === "DELETE") {
        const short = deps.botsRefusal(auth, [...workflowBotIds(workflow.steps), ...workflowBotIds(proposal?.draft.steps), ...routineBots(linked, workflow.id)], needsFor(workflow, linked));
        if (short) return json(res, 403, { error: short });
        if (review) {
          if (!proposal || String(proposal.createdAt) !== url.searchParams.get("createdAt")) return stale();
          return host.discardProposal(workflow.id, proposal.createdAt) ? json(res, 200, { ok: true }) : stale();
        }
      }
      if (method === "DELETE" && workflow.builtIn && !review) return json(res, 409, { error: BUILT_IN_DELETE });
      if (method === "DELETE") return deps.routineEdits.edit(auth, linked, () => {
        deps.writers?.workflowRemoved(workflow, deps.starts()?.list(workflow.id).map((start) => start.id) ?? linked.map((routine) => routine.id));
        return host.remove(workflow.id);
      }) ? json(res, 200, { ok: true }) : json(res, 404, { error: "no such workflow" });
      const reworded = words ? workflowWithWords(body, workflow) : null;
      if (reworded && !reworded.ok) return "stale" in reworded ? stale() : json(res, 400, problemBody([reworded.problem]));
      return save(reworded ? reworded.value : body, workflow, (input) => {
        const saved = deps.routineEdits.edit(auth, linked, () => host.update(workflow.id, input));
        if (saved && deps.writers) {
          const starts = deps.starts(), copy = host.copyFor(saved.id);
          deps.writers.workflowSaved(auth, workflow, saved, (starts?.list(saved.id) ?? []).flatMap((start) => starts!.describe(start.kind, start.id) ?? []), copy && "prompt" in copy ? copy.prompt : undefined);
        }
        return saved;
      }, 200, linked);
    }

    if (runsMatch) {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      const workflow = shown(runsMatch[1]!);
      if (!workflow) return json(res, 404, { error: "no such workflow" });
      const asked = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
      const limit = Number.isFinite(asked) ? Math.min(RUNS_MAX, Math.max(1, asked)) : RUNS_DEFAULT;
      return json(res, 200, { runs: host.runs(workflow.id, limit).filter((run) => workflowRunVisible(run, visible)).map(withoutGraph) });
    }

    if (runMatch) {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      const run = host.run(runMatch[1]!);
      return run && workflowRunVisible(run, visible) ? json(res, 200, { run }) : json(res, 404, { error: "no such run" });
    }

    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    const [, runId, stepId] = again!;
    const old = host.run(runId!);
    if (!old || !workflowRunVisible(old, visible)) return json(res, 404, { error: "no such run" });
    if (old.status === "active") return json(res, 409, { error: "This run is still going." });
    const origin = old.start;
    if (origin?.kind === "run") return json(res, 409, { error: "This review runs again with the next run that needs a look." });
    if (origin?.kind === "webhook" || origin?.kind === "app") {
      const info = deps.starts()?.describe(origin.kind, origin.id);
      if (!info) return json(res, 409, { error: "The automation that started this run is gone." });
      if (!visible.bot(info.botId) || (info.groupId && !visible.group(info.groupId))) return json(res, 404, { error: "no such run" });
      if (info.workflowId !== old.workflowId) return json(res, 409, { error: "This automation now runs another workflow." });
      if (!info.enabled) return json(res, 409, { error: "This automation's start is off. Turn it on first." });
      const workflow = shown(old.workflowId);
      if (!workflow) return json(res, 404, { error: "no such workflow" });
      if (usesBoard(workflow) && !ownerOrAdmin(auth)) return json(res, 403, { error: BOARD_ADMIN });
      const short = deps.botsRefusal(auth, [...workflowBotIds(workflow.steps), info.botId], "chat");
      if (short) return json(res, 403, { error: short });
      if (old.stepRuns.find((step) => step.stepId === stepId)?.status !== "failed") return json(res, 409, { error: "Only a failed step can run again." });
      const step = workflow.steps.find((candidate) => candidate.id === stepId);
      if (!step || step.kind === "note") return json(res, 409, { error: "That step is no longer in the workflow." });
      const firstBot = workflowCopy(workflow, deps.botName).botId;
      const noWatch = deps.starts()?.runRefusal(origin.kind, origin.id, firstBot);
      if (noWatch) return json(res, 403, { error: noWatch });
      try {
        const started = host.runAgainFromEvent(old.runId, stepId!, origin.id, workflow, firstBot);
        return started ? json(res, 201, { run: started }) : json(res, 409, { error: "The automation can't run now." });
      } catch (error) {
        return json(res, 409, publicErrorBody(error, "run an automation again", "The run could not start."));
      }
    }
    const routine = deps.routines()?.listRoutines().find((candidate) => candidate.id === old.routineId);
    if (!routine || !routineVisible(routine, visible)) return json(res, 404, { error: "no such routine" });
    if (routine.workflowId !== old.workflowId) return json(res, 409, { error: "This routine now runs another workflow." });
    const workflow = shown(old.workflowId);
    if (!workflow) return json(res, 404, { error: "no such workflow" });
    if (usesBoard(workflow) && !ownerOrAdmin(auth)) return json(res, 403, { error: BOARD_ADMIN });
    const short = deps.botsRefusal(auth, [...workflowBotIds(workflow.steps), routine.botId, ...(routine.workflowBotIds ?? [])], "chat");
    if (short) return json(res, 403, { error: short });
    if (old.stepRuns.find((step) => step.stepId === stepId)?.status !== "failed") return json(res, 409, { error: "Only a failed step can run again." });
    const step = workflow.steps.find((candidate) => candidate.id === stepId);
    if (!step || step.kind === "note") return json(res, 409, { error: "That step is no longer in the workflow." });
    try {
      const started = host.runAgain(old.runId, stepId!, routine, workflow);
      return started ? json(res, 201, { run: started }) : json(res, 409, { error: "The routine can't run now." });
    } catch (error) {
      if (error instanceof PlaceLostError) return json(res, 409, { error: error.message });
      // A public refusal keeps the status it declares; one with none is a conflict with the run's state.
      if (isPublicError(error)) {
        const status = (error as unknown as { status?: unknown }).status;
        return json(res, typeof status === "number" ? status : 409, { error: error.message });
      }
      return json(res, 500, publicErrorBody(error, "POST workflow step run again", "The run could not start."));
    }
  };
}

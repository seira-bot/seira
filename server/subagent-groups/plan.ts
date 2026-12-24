import { levelWithin, supportsApprovalMode, type ApprovalMode } from "../../shared/approval-mode.ts";
import type { ModelSelection, ProviderAdapter, ProviderInstance } from "../contracts.ts";
import { ENGINE_KINDS, engineCapabilities } from "../runtime/capabilities.ts";
import { signedOut, type SelectableInstance } from "../default-model-selection.ts";
import type { ThreadModelContext } from "../thread-model.ts";
import { supportsWorkspaceFiles } from "../workspace.ts";
import type { ProviderBinding } from "./provider-binding.ts";
import { checkProposal, type ModelChoice, type ProposalProblem, type SubagentAccess, type SubagentTask } from "./proposal.ts";

export type SubagentEngine = SelectableInstance & {
  displayName?: string;
  guestTurns?: ProviderAdapter["capabilities"]["guestTurns"];
  /** Its driver can say that no process of a thread is left. */
  endsSession?: boolean;
  /** Its driver can say which endpoint and account a turn uses. */
  namesAccount?: boolean;
};

/** The registry's description of each provider, with whether it can run a turn without a shell, end its processes and
 * name its account. */
export function subagentEngines<T extends SelectableInstance & { displayName?: string }>(
  described: readonly T[], registry: { get(instanceId: string): ProviderInstance | null },
): Array<T & SubagentEngine> {
  return described.map((engine) => {
    const instance = registry.get(engine.instanceId), adapter = instance?.adapter;
    return { ...engine, guestTurns: adapter?.capabilities.guestTurns, endsSession: Boolean(adapter?.endSession), namesAccount: Boolean(instance?.identity) };
  });
}

/** What the person allows a group to use. A field left out allows any value of it. */
export type ModelGrant = Pick<ModelSelection, "instanceId"> & Partial<ModelSelection>;

export interface GroupAuthority extends Pick<ThreadModelContext, "refusal" | "allows"> {
  /** Security invariant: comes from the person's own choice, never from the proposal. Empty allows nothing. */
  models: readonly ModelGrant[];
  /** The original chat's level. No child runs above it. */
  approvalMode: ApprovalMode;
  /** Whether a task may change files here at all. */
  mayWrite: boolean;
}

export type ChoiceProblem =
  | "unknown_provider" | "model_not_offered" | "ambiguous" | "not_approved" | "denied_by_policy"
  | "unavailable" | "signed_out" | "model_blocked" | "cli_update_needed"
  | "effort_unsupported" | "variant_unsupported" | "access_unsupported" | "level_unsupported"
  | "account_unknown";

export type RefusedChoice = { choice: ModelChoice; reason: ChoiceProblem; /** What an ambiguous choice could mean. */ matches?: Array<{ instanceId: string; model: string }>; detail?: string };

export type PlannedTask = Omit<SubagentTask, "models" | "approvalMode"> & {
  selection: ModelSelection;
  approvalMode: ApprovalMode;
  /** The endpoint and the account that its provider had when it was planned. */
  provider: ProviderBinding;
  /** The choices before the one used, for the preview to explain. */
  skipped: RefusedChoice[];
  /** The finished task that this one goes on from. */
  follows?: FollowedTask;
};

/** Copied into the plan, so the approval covers all that the helper gets, and the earlier group may be removed meanwhile. */
export interface FollowedTask {
  groupId: string;
  taskId: string;
  /** What was asked and answered before, oldest first. `messages`: what the person wrote while that task ran. */
  earlier: Array<{ instructions: string; messages: string[]; result: string }>;
}
/** A task whose model is settled, before its provider was asked what it reaches. */
export type SettledTask = Omit<PlannedTask, "provider">;

export type GroupProblem = ProposalProblem
  | { code: "level_not_allowed"; taskId: string; approvalMode: ApprovalMode }
  | { code: "writes_not_allowed"; taskId: string }
  | { code: "no_model"; taskId: string; refused: RefusedChoice[] };

export type GroupPlan = { ok: true; tasks: SettledTask[] } | { ok: false; problems: GroupProblem[] };

type Match = { engine: SubagentEngine; model: string };

const sameName = (a: string | undefined, b: string) => a?.trim().toLowerCase() === b.trim().toLowerCase();

const unavailable = ({ snapshot }: SubagentEngine): Pick<RefusedChoice, "reason" | "detail"> =>
  ({ reason: "unavailable", ...(snapshot.reason ? { detail: snapshot.reason } : {}) });

function modelsNamed(engine: SubagentEngine, name: string): string[] {
  const { default: standard, options } = engine.models;
  if (name === standard || options.some((option) => option.id === name)) return [name];
  return [...new Set(options.filter((option) => sameName(option.label, name)).map((option) => option.id))];
}

function find(choice: ModelChoice, engines: readonly SubagentEngine[], grants: readonly ModelGrant[]): Match | RefusedChoice {
  const named = choice.provider;
  const exact = engines.filter((engine) => engine.instanceId === named);
  const providers = named === undefined ? engines : exact.length ? exact : engines.filter((engine) => sameName(engine.displayName, named));
  if (!providers.length) return { choice, reason: "unknown_provider" };
  if (named !== undefined && providers.length === 1 && !grants.some(({ instanceId }) => instanceId === providers[0]!.instanceId)) return { choice, reason: "not_approved" };
  const matches = providers.flatMap((engine) => modelsNamed(engine, choice.model).map((model) => ({ engine, model })));
  // Two accounts under one name stay ambiguous even when only one lists the model: which one was meant is not known.
  if (named !== undefined && providers.length > 1) {
    return { choice, reason: "ambiguous", matches: providers.map((engine) => ({ instanceId: engine.instanceId, model: choice.model })) };
  }
  if (matches.length > 1) return { choice, reason: "ambiguous", matches: matches.map(({ engine, model }) => ({ instanceId: engine.instanceId, model })) };
  if (matches[0]) return matches[0];
  const [provider] = providers;
  if (named !== undefined && provider!.snapshot.state !== "available") return { choice, ...unavailable(provider!) };
  return { choice, reason: "model_not_offered" };
}

const granted = (selection: ModelSelection, grants: readonly ModelGrant[]) => grants.some((grant) =>
  grant.instanceId === selection.instanceId && (["model", "effort", "variant"] as const).every((key) => grant[key] === undefined || grant[key] === selection[key]));

/** Engines whose turn without a shell still reads the files in its own folder: Codex refuses every file tool there. */
const READS_FILES_WITHOUT_SHELL: ReadonlySet<string> = new Set(["claudeAgent"]);

/** Security invariant: only a turn without a shell, held to its own folder, can be kept from changing the person's files.
 * Claude still asks to write in that folder, so whoever runs the task gives it a disposable one and refuses the request.
 * A writer's files count only once its processes are gone, so its driver has to be able to say so. */
function canHold(engine: SubagentEngine, access: SubagentAccess): boolean {
  if (access === "write") return engine.endsSession === true && ENGINE_KINDS.includes(engine.driverKind) && engineCapabilities(engine.driverKind).full && supportsWorkspaceFiles(engine.driverKind);
  return engine.guestTurns === "confined" && (access === "none" || READS_FILES_WITHOUT_SHELL.has(engine.driverKind));
}

/** Engines that hold a writer to every level they offer. Others run their own shell, or read outside the folder, without
 * asking at Ask (Pi, the ACP agents), or run at Full access only (Antigravity). */
const HOLDS_LEVELS: ReadonlySet<string> = new Set(["claudeAgent", "codex"]);

const canRunAt = (engine: SubagentEngine, access: SubagentAccess, level: ApprovalMode) =>
  supportsApprovalMode(engine.driverKind, level) && (access !== "write" || level === "full" || HOLDS_LEVELS.has(engine.driverKind));

function choiceProblem(match: Match, selection: ModelSelection, access: SubagentAccess, level: ApprovalMode, authority: GroupAuthority): Pick<RefusedChoice, "reason" | "detail"> | null {
  const { engine } = match;
  if (!granted(selection, authority.models)) return { reason: "not_approved" };
  const refusal = authority.refusal?.(engine);
  if (refusal !== undefined) return { reason: "denied_by_policy", detail: refusal };
  if (authority.allows?.(selection) === false) return { reason: "denied_by_policy" };
  if (engine.enabled === false || engine.snapshot.state !== "available") return unavailable(engine);
  if (signedOut(engine)) return { reason: "signed_out" };
  const option = engine.models.options.find((candidate) => candidate.id === match.model);
  if (option?.orgBlocked) return { reason: "model_blocked" };
  if (option?.needsCliUpdate) return { reason: "cli_update_needed", detail: option.needsCliUpdate };
  if (selection.effort !== undefined && !engine.capabilities?.effortLevels?.includes(selection.effort)) return { reason: "effort_unsupported" };
  if (selection.variant !== undefined && (!engine.capabilities?.modelVariants ||
    (option?.variants?.length && !option.variants.some((variant) => variant.id === selection.variant)))) return { reason: "variant_unsupported" };
  if (!canHold(engine, access)) return { reason: "access_unsupported" };
  if (!canRunAt(engine, access, level)) return { reason: "level_unsupported" };
  if (engine.namesAccount === false) return { reason: "account_unknown" };
  return null;
}

/** These mean the proposal itself is wrong, so a later choice never covers for them. */
const NEVER_SKIPPED: ReadonlySet<ChoiceProblem> = new Set(["ambiguous", "not_approved"]);

function chooseModel(task: SubagentTask, level: ApprovalMode, engines: readonly SubagentEngine[], authority: GroupAuthority):
  { selection: ModelSelection; skipped: RefusedChoice[] } | { refused: RefusedChoice[] } {
  const read = task.models.map((choice): { refused: RefusedChoice } | { selection: ModelSelection } => {
    const match = find(choice, engines, authority.models);
    if ("reason" in match) return { refused: match };
    const selection: ModelSelection = {
      instanceId: match.engine.instanceId, model: match.model,
      ...(choice.effort !== undefined ? { effort: choice.effort } : {}), ...(choice.variant !== undefined ? { variant: choice.variant } : {}),
    };
    const problem = choiceProblem(match, selection, task.access, level, authority);
    return problem ? { refused: { choice, ...problem } } : { selection };
  });
  const refused = read.flatMap((one) => "refused" in one ? [one.refused] : []);
  const used = read.findIndex((one) => "selection" in one);
  const chosen = read[used];
  if (!chosen || !("selection" in chosen) || refused.some(({ reason }) => NEVER_SKIPPED.has(reason))) return { refused };
  return { selection: chosen.selection, skipped: read.slice(0, used).flatMap((one) => "refused" in one ? [one.refused] : []) };
}

/** Checks a proposed group and settles each task's model, in the proposal's order. Creates and starts nothing. Every
 * problem is returned, not only the first. Whoever starts a task checks its model again: a sign-in can end in between. */
export function planGroup(raw: unknown, engines: readonly SubagentEngine[], authority: GroupAuthority): GroupPlan {
  const proposal = checkProposal(raw);
  if (!proposal.ok) return proposal;
  const problems: GroupProblem[] = [];
  const planned: SettledTask[] = [];
  for (const { models, approvalMode, ...task } of proposal.tasks) {
    if (task.access === "write" && !authority.mayWrite) {
      problems.push({ code: "writes_not_allowed", taskId: task.id });
      continue;
    }
    // A turn without a shell runs at Ask on every engine that has one.
    const level = approvalMode ?? (task.access === "write" ? authority.approvalMode : "ask");
    if (!levelWithin(level, authority.approvalMode) || (task.access !== "write" && level !== "ask")) {
      problems.push({ code: "level_not_allowed", taskId: task.id, approvalMode: level });
      continue;
    }
    const chosen = chooseModel({ ...task, models }, level, engines, authority);
    if ("refused" in chosen) problems.push({ code: "no_model", taskId: task.id, refused: chosen.refused });
    else planned.push({ ...task, approvalMode: level, ...chosen });
  }
  return problems.length ? { ok: false, problems } : { ok: true, tasks: planned };
}

export type StartProblem = { reason: ChoiceProblem | "level_not_allowed" | "writes_not_allowed" | "endpoint_changed" | "account_changed"; detail?: string };

/** Whether the person still allows a task approved earlier. Reads no provider, so a task that runs can be asked too. */
export function authorityProblem({ selection, access, approvalMode: level }: SettledTask, authority: GroupAuthority): StartProblem | null {
  if (access === "write" && !authority.mayWrite) return { reason: "writes_not_allowed" };
  if (!levelWithin(level, authority.approvalMode) || (access !== "write" && level !== "ask")) return { reason: "level_not_allowed" };
  if (!granted(selection, authority.models)) return { reason: "not_approved" };
  return authority.allows?.(selection) === false ? { reason: "denied_by_policy" } : null;
}

/** Whether a task approved earlier may still start, on exactly the model it was approved with. Security invariant: ask it
 * at every start, with what the provider and the person's grants say then. Nothing stands in for a refused model. */
export function startProblem(task: SettledTask, engines: readonly SubagentEngine[], authority: GroupAuthority): StartProblem | null {
  const { selection, access, approvalMode: level } = task;
  const refused = authorityProblem(task, authority);
  if (refused) return refused;
  const engine = engines.find(({ instanceId }) => instanceId === selection.instanceId);
  if (!engine) return { reason: "unknown_provider" };
  const problem = choiceProblem({ engine, model: selection.model }, selection, access, level, authority);
  if (problem) return problem;
  const { default: standard, options } = engine.models;
  return selection.model === standard || options.some(({ id }) => id === selection.model) ? null : { reason: "model_not_offered" };
}

/** Whether a provider still reaches what a task was planned with. Security invariant: ask it at the approval, at every
 * start, and before a result counts. A provider that cannot say what it reaches is not the approved one. */
export function providerProblem({ provider }: PlannedTask, now: ProviderBinding | undefined): StartProblem | null {
  if (!now) return { reason: "account_unknown" };
  if (now.endpoint !== provider.endpoint) return { reason: "endpoint_changed" };
  return now.account === provider.account ? null : { reason: "account_changed" };
}

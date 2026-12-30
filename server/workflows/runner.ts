import { MAX_EVENT_CHARS } from "../app-events.ts";
import { workflowInputText } from "../../shared/workflow-input.ts";
import { evaluateRule, workflowPost } from "../../shared/workflow-rules.ts";
import {
  WORKFLOW_FRAME_OUTPUT_CHARS,
  WORKFLOW_RUN_BOT,
  WORKFLOW_STEP_OUTPUT_CHARS,
  type Workflow,
  type WorkflowBranch,
  type WorkflowFrame,
  type WorkflowGraph,
  type WorkflowRun,
  type WorkflowStep,
  type WorkflowStepErrorCode,
  type WorkflowStepRun,
} from "../../shared/workflows.ts";
import { isPublicError, PublicError } from "../public-error.ts";
import { redactSecretsInText } from "../redact.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import type { RoutineAccess } from "../../shared/routines.ts";
import type { AutomationTurn } from "../routine-command.ts";
import { continuityCarry, type ReportReader } from "../routine-execution.ts";
import type { Routine, RoutineRun } from "../routines.ts";
import { botIdsOf, outgoing, reachable, runnable, startSteps, stepById, stepLabel, stepOrder } from "./graph.ts";
import { WORKFLOW_DELIVERY_WAIT, WORKFLOW_TIME_WAIT, workflowBotWait } from "./rest-text.ts";
import { botStepPrompt, checkPrompt, parseCheckAnswer } from "./step-prompt.ts";
import type { WorkflowStore } from "./store.ts";
import { runnableProblem } from "./validate.ts";

export type WorkflowRunState = "working" | "waiting" | "completed" | "failed";
export type StepResult = { ok: true; text: string } | { ok: false; error: string; busy?: true; needsPerson?: true };
export interface StepTurn extends AutomationTurn {
  run: RoutineRun;
  stepId: string;
  botId: string;
  threadId: string;
  /** Not the run's first turn: a usage cap does not refuse it. */
  continuesRun: boolean;
  /** What this step runs with: its own choice, else the routine's. */
  access?: RoutineAccess;
  modelSelection?: ModelSelection;
  settle(result: StepResult): void;
}
export interface StepThreadOptions {
  /** The step needs a chat of its own: not the run's first one. */
  own: boolean;
  modelSelection?: ModelSelection;
  /** A chat an earlier run used for this same step. Used only while it still fits what the step needs now. */
  reuse?: string;
  access?: RoutineAccess;
}
export interface WorkflowRunnerDeps {
  now(): number;
  /** Returns a cancel function. */
  setTimer(at: number, fire: () => void): () => void;
  store: WorkflowStore;
  botName(botId: string): string | undefined;
  botState(botId: string): "ready" | "busy" | "missing";
  /** The run's chat for this bot: an existing one, or a new chat marked as this run's. */
  threadFor(run: RoutineRun, botId: string, options: StepThreadOptions): string | null;
  /** The run owns this chat: its limits and its access apply there. */
  bindThread?(run: RoutineRun, threadId: string, access?: RoutineAccess): void;
  commandProblem?(runId: string, stepId: string): string | undefined;
  startTurn(turn: StepTurn): void;
  stopTurn(botId: string, threadId: string, runId: string): Promise<void>;
  boardTodo?(run: RoutineRun, stepId: string, title: string): string;
  /** Keeps `text` as the cause of the run that the event names; returns that run's id. */
  spendingNote?(run: RoutineRun, event: string | undefined, text: string): string;
  /** `fromThreadId`: the chat the text was said in. */
  post(run: RoutineRun, stepId: string, text: string, onWritten: (messageId: string) => void, fromThreadId?: string): void;
  /** A step's prompt in `threadId` holds text said in `fromThreadId`, whose AI account that chat then has to stay with. */
  takesFrom?(fromThreadId: string, threadId: string): void;
  reportReader?(botId: string, threadId: string): ReportReader;
  /** The run ended well: its last bot step's chat holds the result the briefing reads. */
  brief?(run: RoutineRun, threadId: string): void;
  runState(runId: string, state: WorkflowRunState, detail?: string): RoutineRun | null;
  routineRun(runId: string): RoutineRun | null;
  routines(): readonly Routine[];
  runs(): readonly RoutineRun[];
  emit(frame: WorkflowFrame): void;
}
export interface WorkflowRunner {
  start(run: RoutineRun, threadId: string, onDispatchError: (message: string) => void): Promise<void>;
  prepareFrom(run: RoutineRun, from: WorkflowRun, stepId: string, workflow: Workflow): void;
  routineRunChanged(run: RoutineRun): void;
  /** A question to the person opened (attention text) or closed (null) in a step's chat. */
  asked(threadId: string, attention: string | null): void;
  recover(): void;
  close(): void;
}

export const BUSY_POLL_MS = 30_000;
export const BUSY_MAX_MS = 180 * 60_000;
export const STEP_ATTEMPTS = 2;

const FINAL_ROUTINE_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "missed"]);
const PENDING_ROUTINE_STATUSES: ReadonlySet<string> = new Set(["queued", "running", "waiting"]);

const RETRY_INCOMPLETE = "Seira could not recover the retry. Check the original run before you try again.";

function retryMatches(run: RoutineRun, saved: WorkflowRun | null): boolean {
  const retry = run.workflowRetry;
  return !retry || (saved !== null && saved.workflowId === run.workflowId && saved.routineId === run.routineId
    && saved.fromRunId === retry.fromRunId && saved.startStepId === retry.startStepId);
}

const RUN_BOT_ONLY = "Only a finished run that needs a look can start this workflow.";
const RUN_READS_ONLY = "A run review reads and drafts only.";
const RUN_POSTS_TO_SPENDING = "A run review posts only to Spending.";

/** Puts the bot that did the run into the steps that name it. Returns why the run cannot start, else null.
 * Security: a finished run starts this without a person, so the run and each of its bot steps read and draft only, and
 * so does an AI check, which takes the run's access; and it posts only to Spending. Whatever the owner put in the workflow. */
function withRunBot(graph: WorkflowGraph, run: Pick<RoutineRun, "eventSource" | "botId" | "access">): string | null {
  const named = graph.steps.some((step) => (step.kind === "bot" || step.kind === "input") && step.botId === WORKFLOW_RUN_BOT);
  if (named && run.eventSource !== "run") return RUN_BOT_ONLY;
  if (run.eventSource !== "run") return null;
  if (run.access !== "read-and-draft") return RUN_READS_ONLY;
  if (graph.steps.some((step) => step.kind === "post" && step.destination !== "spending")) return RUN_POSTS_TO_SPENDING;
  for (const step of graph.steps) {
    if ((step.kind === "bot" || step.kind === "input") && step.botId === WORKFLOW_RUN_BOT) step.botId = run.botId;
    if (step.kind === "bot") step.access = "read-and-draft";
  }
  return null;
}

function clipped(text: string, max: number): { text: string; clipped: boolean } {
  return text.length > max ? { text: `${text.slice(0, max - 1).trimEnd()}…`, clipped: true } : { text, clipped: false };
}

export function workflowRunFrame(run: WorkflowRun): Extract<WorkflowFrame, { kind: "workflow.run" }> {
  const { graph: _graph, ...rest } = run;
  return {
    kind: "workflow.run",
    run: {
      ...rest,
      threads: { ...run.threads },
      botIds: [...run.botIds],
      stepRuns: run.stepRuns.map((step) => {
        if (step.output === undefined || step.output.length <= WORKFLOW_FRAME_OUTPUT_CHARS) return { ...step };
        return { ...step, output: step.output.slice(0, WORKFLOW_FRAME_OUTPUT_CHARS), outputClipped: true as const };
      }),
    },
  };
}

interface LiveTurn { stepId: string; botId: string; threadId: string }

export function createWorkflowRunner(deps: WorkflowRunnerDeps): WorkflowRunner {
  const { store } = deps;
  const timers = new Map<string, () => void>();
  const live = new Map<string, LiveTurn>();

  const fresh = (runId: string): WorkflowRun | null => {
    const run = store.run(runId);
    return run && run.status === "active" ? run : null;
  };
  const publish = (run: WorkflowRun) => deps.emit(workflowRunFrame(run));
  const patch = (step: WorkflowStepRun, changes: Partial<Record<keyof WorkflowStepRun, unknown>>) => {
    const record = step as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) delete record[key];
      else record[key] = value;
    }
  };
  const upsert = (run: WorkflowRun, step: WorkflowStepRun) => {
    const index = run.stepRuns.findIndex((candidate) => candidate.stepId === step.stepId);
    if (index >= 0) run.stepRuns[index] = step;
    else run.stepRuns.push(step);
  };
  const saveStep = (run: WorkflowRun, step: WorkflowStepRun) => {
    run.updatedAt = deps.now();
    run.currentStepId = step.stepId;
    upsert(run, step);
    store.putStep(run, step);
    publish(run);
  };
  const saveRun = (run: WorkflowRun) => {
    run.updatedAt = deps.now();
    store.putRun(run);
    publish(run);
  };
  const stepRunOf = (run: WorkflowRun, stepId: string, from: string | undefined): WorkflowStepRun =>
    run.stepRuns.find((candidate) => candidate.stepId === stepId) ?? { stepId, status: "waiting", ...(from === undefined ? {} : { fromStepId: from }) };

  const arm = (runId: string, at: number, fire: () => void) => {
    timers.get(runId)?.();
    timers.set(runId, deps.setTimer(at, () => {
      timers.delete(runId);
      fire();
    }));
  };
  const disarm = (runId: string) => {
    timers.get(runId)?.();
    timers.delete(runId);
  };

  const previousOutput = (run: WorkflowRun, step: WorkflowStepRun): string | undefined => {
    if (step.stepId === run.startStepId && run.input) return run.input.output;
    if (step.stepId === run.startStepId && run.event !== undefined && step.fromStepId === undefined) return run.event;
    return step.fromStepId === undefined ? undefined : run.stepRuns.find((candidate) => candidate.stepId === step.fromStepId)?.output;
  };
  const previousOf = (run: WorkflowRun, step: WorkflowStepRun): { label: string; output: string } | undefined => {
    const output = previousOutput(run, step);
    const from = step.fromStepId === undefined ? undefined : stepById(run.graph, step.fromStepId);
    if (output && from) return { label: stepLabel(from, deps.botName), output };
    return output && step.stepId === run.startStepId && run.event !== undefined && !run.input ? { label: "event", output } : undefined;
  };

  /** The chat a step's output was said in: its own, or that of the nearest step before it with one. */
  const saidIn = (run: WorkflowRun, stepRun: WorkflowStepRun | undefined): string | undefined => {
    const seen = new Set<string>();
    let one = stepRun;
    while (one && !seen.has(one.stepId)) {
      if (one.threadId) return one.threadId;
      seen.add(one.stepId);
      const before = one.fromStepId;
      if (one.stepId === run.startStepId && run.input) return run.input.threadId;
      one = before === undefined ? undefined : run.stepRuns.find((candidate) => candidate.stepId === before);
    }
    return undefined;
  };
  /** Before a turn whose prompt holds the output of the step before it. */
  const takePrevious = (run: WorkflowRun, stepRun: WorkflowStepRun, threadId: string) => {
    if (!previousOutput(run, stepRun)) return;
    const from = saidIn(run, { ...stepRun, threadId: undefined });
    if (from !== undefined) deps.takesFrom?.(from, threadId);
  };

  const settleUnreached = (run: WorkflowRun, status: "skipped" | "not_run") => {
    for (const step of stepOrder(run.graph)) {
      const stepRun = run.stepRuns.find((candidate) => candidate.stepId === step.id);
      if (!stepRun) run.stepRuns.push({ stepId: step.id, status });
      else if (status === "not_run" && (stepRun.status === "waiting" || stepRun.status === "running")) patch(stepRun, { status: "not_run" });
    }
  };

  function complete(run: WorkflowRun, output: string) {
    const routineRun = deps.routineRun(run.runId);
    const explicitDelivery = run.graph.steps.some((step) => step.kind === "input" || step.kind === "post");
    if (routineRun?.postsResult && routineRun.deliver !== "brief" && !explicitDelivery) {
      const last = run.stepRuns.find((candidate) => candidate.stepId === run.currentStepId);
      const step = last && stepById(run.graph, last.stepId);
      if (last && step && !last.postedMessageId) return deliver(run, step, last, output);
    }
    finish(run, output);
  }

  function finish(run: WorkflowRun, output: string) {
    settleUnreached(run, "skipped");
    run.status = "completed";
    saveRun(run);
    disarm(run.runId);
    const done = deps.runState(run.runId, "completed", output);
    if (!done) return;
    if (done.deliver === "brief") {
      const last = run.stepRuns.findLast((candidate) => candidate.threadId !== undefined && stepById(run.graph, candidate.stepId)?.kind === "bot");
      if (last?.threadId) deps.brief?.(done, last.threadId);
    }
  }

  function fail(run: WorkflowRun, stepRun: WorkflowStepRun, step: WorkflowStep, code: WorkflowStepErrorCode, error: string) {
    const said = redactSecretsInText(error).slice(0, 500);
    patch(stepRun, { status: "failed", error: said, errorCode: code, finishedAt: deps.now(), waitingFor: undefined, resumeAt: undefined, busySince: undefined });
    upsert(run, stepRun);
    run.currentStepId = stepRun.stepId;
    settleUnreached(run, "not_run");
    run.status = "failed";
    live.delete(run.runId);
    saveRun(run);
    disarm(run.runId);
    deps.runState(run.runId, "failed", `${stepLabel(step, deps.botName)} failed: ${said}`);
  }

  function halt(run: WorkflowRun, status: "failed" | "stopped", code: WorkflowStepErrorCode, message: string) {
    const turn = live.get(run.runId);
    live.delete(run.runId);
    disarm(run.runId);
    const said = redactSecretsInText(message).slice(0, 500);
    for (const stepRun of run.stepRuns) {
      if (stepRun.status === "running" || stepRun.status === "waiting") {
        patch(stepRun, { status: "failed", error: said, errorCode: code, finishedAt: deps.now(), waitingFor: undefined, resumeAt: undefined, busySince: undefined });
      }
    }
    settleUnreached(run, "not_run");
    run.status = status;
    saveRun(run);
    if (turn) {
      try {
        void Promise.resolve(deps.stopTurn(turn.botId, turn.threadId, run.runId)).catch(() => {});
      } catch { /* the chat may already be idle */ }
    }
  }

  function again(runId: string, stepId: string, restarted = false) {
    const run = fresh(runId);
    if (!run) return;
    const stepRun = run.stepRuns.find((candidate) => candidate.stepId === stepId);
    enter(run, stepId, stepRun?.fromStepId, restarted);
  }

  function enter(run: WorkflowRun, stepId: string, from: string | undefined, restarted = false) {
    const step = stepById(run.graph, stepId);
    if (!step || !runnable(step)) return complete(run, run.stepRuns.find((candidate) => candidate.stepId === from)?.output ?? "");
    switch (step.kind) {
      case "input": {
        const stepRun = stepRunOf(run, step.id, from);
        const input = previousOutput(run, stepRun) ?? "";
        patch(stepRun, { status: "done", startedAt: deps.now(), finishedAt: deps.now(), output: input });
        saveStep(run, stepRun);
        return next(run, step, stepRun);
      }
      case "rule": {
        const stepRun = stepRunOf(run, step.id, from);
        const input = previousOutput(run, stepRun) ?? "";
        stepRun.startedAt = deps.now();
        return decide(run, step, stepRun, evaluateRule(step, input), input);
      }
      case "bot": return runBot(run, step, from, restarted);
      case "check": return runCheck(run, step, from);
      case "wait": return runWait(run, step, from);
      case "post": return runPost(run, step, from);
      case "note": return complete(run, "");
      default: return fail(run, stepRunOf(run, stepId, from), step, "turn_failed", "This step is from a newer version of Seira and can't run here.");
    }
  }

  function next(run: WorkflowRun, step: WorkflowStep, stepRun: WorkflowStepRun) {
    const branch = step.kind === "check" || step.kind === "rule";
    if (branch && stepRun.answer !== "yes" && stepRun.answer !== "no") {
      return fail(run, stepRun, step, "check_unclear", "This step has no saved decision. Run it again.");
    }
    const target = outgoing(run.graph, step.id).find((connection) => {
      if (branch && connection.branch !== stepRun.answer) return false;
      const to = stepById(run.graph, connection.to);
      return to !== undefined && runnable(to);
    });
    if (!target) return complete(run, stepRun.output ?? "");
    enter(run, target.to, step.id);
  }

  function waitBusy(run: WorkflowRun, stepRun: WorkflowStepRun, step: WorkflowStep, botId: string) {
    const now = deps.now();
    const since = stepRun.busySince ?? now;
    const name = deps.botName(botId) ?? "The bot";
    if (now - since > BUSY_MAX_MS) return fail(run, stepRun, step, "bot_busy_too_long", `${name} stayed busy for 3 hours.`);
    patch(stepRun, { status: "waiting", waitingFor: "bot", botId, busySince: since, startedAt: stepRun.startedAt ?? now });
    saveStep(run, stepRun);
    deps.runState(run.runId, "waiting", workflowBotWait(name));
    arm(run.runId, now + BUSY_POLL_MS, () => again(run.runId, step.id));
  }

  function launch(
    run: WorkflowRun,
    routineRun: RoutineRun,
    stepRun: WorkflowStepRun,
    botId: string,
    threadId: string,
    input: AutomationTurn,
    continuesRun: boolean,
    settings: { access?: RoutineAccess; modelSelection?: ModelSelection },
    onResult: (current: WorkflowRun, result: StepResult) => void,
  ) {
    const turn: LiveTurn = { stepId: stepRun.stepId, botId, threadId };
    live.set(run.runId, turn);
    const settle = (result: StepResult) => {
      if (live.get(run.runId) !== turn) return;
      live.delete(run.runId);
      const current = fresh(run.runId);
      if (current) onResult(current, result);
    };
    try {
      deps.startTurn({ run: routineRun, stepId: stepRun.stepId, botId, threadId, ...input, continuesRun, ...(settings.access ? { access: settings.access } : {}), ...(settings.modelSelection ? { modelSelection: settings.modelSelection } : {}), settle });
    } catch (error) {
      settle({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  const holdsTurn = (stepRun: WorkflowStepRun | undefined): boolean =>
    stepRun !== undefined && (stepRun.status === "running" || (stepRun.status === "waiting" && stepRun.waitingFor === "person"));

  const previousStepThread = (run: WorkflowRun, stepId: string): string | undefined => {
    for (const earlier of store.runsOf(run.workflowId, 50)) {
      if (earlier.runId === run.runId || earlier.routineId !== run.routineId) continue;
      const thread = earlier.stepRuns.find((candidate) => candidate.stepId === stepId)?.threadId;
      if (thread) return thread;
    }
    return undefined;
  };

  /** The bot starts: its chat, its attempt count and the run's own state, saved before the turn begins. */
  function beginTurn(run: WorkflowRun, stepRun: WorkflowStepRun, step: WorkflowStep, botId: string, chatOf: Extract<WorkflowStep, { kind: "bot" }> | undefined): { routineRun: RoutineRun; threadId: string; access?: RoutineAccess; modelSelection?: ModelSelection } | null {
    const routineRun = deps.routineRun(run.runId);
    if (!routineRun) {
      halt(run, "stopped", "run_stopped", "The run is gone.");
      return null;
    }
    const routine = deps.routines().find((candidate) => candidate.id === routineRun.routineId);
    const modelSelection = chatOf?.modelSelection ?? routine?.modelSelection;
    const access = chatOf?.access ?? routineRun.access;
    const own = chatOf?.modelSelection !== undefined;
    const key = chatOf && (own || routineRun.sameConversation === true) ? `${botId}#${chatOf.id}` : botId;
    const startsHere = chatOf !== undefined && chatOf.id === run.startStepId && botId === routineRun.botId && !own;
    const known = run.threads[key] ?? (startsHere ? routineRun.threadId : undefined);
    const reuse = known === undefined && chatOf && routineRun.sameConversation ? previousStepThread(run, chatOf.id) : undefined;
    const threadId = known ?? deps.threadFor(routineRun, botId, { own: key !== botId, ...(modelSelection ? { modelSelection } : {}), ...(reuse ? { reuse } : {}), ...(access ? { access } : {}) });
    if (!threadId) {
      fail(run, stepRun, step, "turn_failed", `Could not open a chat for ${deps.botName(botId) ?? "the bot"}.`);
      return null;
    }
    const newThread = run.threads[key] !== threadId;
    run.threads[key] = threadId;
    deps.bindThread?.(routineRun, threadId, access);
    patch(stepRun, {
      status: "running", botId, threadId, attempts: (stepRun.attempts ?? 0) + 1, startedAt: stepRun.startedAt ?? deps.now(),
      waitingFor: undefined, resumeAt: undefined, error: undefined, errorCode: undefined, finishedAt: undefined,
    });
    if (newThread) {
      upsert(run, stepRun);
      run.currentStepId = stepRun.stepId;
      saveRun(run);
    } else saveStep(run, stepRun);
    deps.runState(run.runId, "working");
    return { routineRun, threadId, ...(access ? { access } : {}), ...(modelSelection ? { modelSelection } : {}) };
  }

  const isFirstTurn = (run: WorkflowRun, stepRun: WorkflowStepRun): boolean =>
    !run.stepRuns.some((candidate) => candidate.stepId !== stepRun.stepId && !candidate.carried && (candidate.attempts ?? 0) > 0);

  function runBot(run: WorkflowRun, step: Extract<WorkflowStep, { kind: "bot" }>, from: string | undefined, restarted: boolean) {
    const stepRun = stepRunOf(run, step.id, from);
    const blocked = deps.commandProblem?.(run.runId, step.id);
    if (blocked) return fail(run, stepRun, step, "restart_cut", blocked);
    const name = deps.botName(step.botId) ?? "The bot";
    const state = deps.botState(step.botId);
    if (state === "missing") return fail(run, stepRun, step, "bot_missing", `${name} is no longer available.`);
    if (state === "busy") return waitBusy(run, stepRun, step, step.botId);
    const first = isFirstTurn(run, stepRun);
    const began = beginTurn(run, stepRun, step, step.botId, step);
    if (!began) return;
    const carry = first ? continuityCarry(began.routineRun, deps.routines(), deps.runs(), deps.reportReader?.(step.botId, began.threadId)) : null;
    const previous = previousOf(run, stepRun);
    takePrevious(run, stepRun, began.threadId);
    const prompt = botStepPrompt({ run: began.routineRun, stepId: step.id, instruction: step.instruction, first, carry, ...(previous ? { previous } : {}), restarted });
    launch(run, began.routineRun, stepRun, step.botId, began.threadId, prompt, !first || (stepRun.attempts ?? 0) > 1, began, (current, result) => {
      const currentStep = stepRunOf(current, step.id, from);
      if (!holdsTurn(currentStep)) return;
      if (result.ok) {
        const output = clipped(redactSecretsInText(result.text).trim(), WORKFLOW_STEP_OUTPUT_CHARS);
        patch(currentStep, { status: "done", output: output.text, outputClipped: output.clipped ? true : undefined, finishedAt: deps.now(), waitingFor: undefined, busySince: undefined });
        saveStep(current, currentStep);
        return next(current, step, currentStep);
      }
      if (result.busy) {
        patch(currentStep, { attempts: Math.max(0, (currentStep.attempts ?? 1) - 1) });
        return waitBusy(current, currentStep, step, step.botId);
      }
      if (result.needsPerson) return fail(current, currentStep, step, "needs_person", `${name} asked you a question. Answer it in the chat, then run again from here.`);
      return fail(current, currentStep, step, "turn_failed", result.error);
    });
  }

  const botBefore = (run: WorkflowRun, stepRun: WorkflowStepRun): Extract<WorkflowStep, { kind: "bot" | "input" }> | undefined => {
    const seen = new Set<string>();
    let id = stepRun.fromStepId;
    while (id !== undefined && !seen.has(id)) {
      seen.add(id);
      const step = stepById(run.graph, id);
      if (step?.kind === "bot" || step?.kind === "input") return step;
      id = run.stepRuns.find((candidate) => candidate.stepId === id)?.fromStepId;
    }
    return undefined;
  };

  function runCheck(run: WorkflowRun, step: Extract<WorkflowStep, { kind: "check" }>, from: string | undefined) {
    const stepRun = stepRunOf(run, step.id, from);
    const before = botBefore(run, stepRun);
    const botId = before?.botId;
    if (botId === undefined) return fail(run, stepRun, step, "bot_missing", "AI check: no bot step comes before it.");
    const name = deps.botName(botId) ?? "The bot";
    const state = deps.botState(botId);
    if (state === "missing") return fail(run, stepRun, step, "bot_missing", `${name} is no longer available.`);
    if (state === "busy") return waitBusy(run, stepRun, step, botId);
    const first = isFirstTurn(run, stepRun);
    const began = beginTurn(run, stepRun, step, botId, before?.kind === "bot" ? before : undefined);
    if (!began) return;
    const input = previousOutput(run, stepRun) ?? "";
    takePrevious(run, stepRun, began.threadId);
    launch(run, began.routineRun, stepRun, botId, began.threadId, { prompt: checkPrompt(run.workflowName, step.question, input) }, !first || (stepRun.attempts ?? 0) > 1, began, (current, result) => {
      const currentStep = stepRunOf(current, step.id, from);
      if (!holdsTurn(currentStep)) return;
      if (!result.ok) {
        if (result.busy) {
          patch(currentStep, { attempts: Math.max(0, (currentStep.attempts ?? 1) - 1) });
          return waitBusy(current, currentStep, step, botId);
        }
        if (result.needsPerson) return fail(current, currentStep, step, "needs_person", `${name} asked you a question. Answer it in the chat, then run again from here.`);
        return fail(current, currentStep, step, "turn_failed", result.error);
      }
      const answer = parseCheckAnswer(result.text);
      if (!answer) return fail(current, currentStep, step, "check_unclear", `The answer was not a clear yes or no: “${result.text.trim().slice(0, 40)}”`);
      decide(current, step, currentStep, answer, input);
    });
  }

  function decide(run: WorkflowRun, step: WorkflowStep, stepRun: WorkflowStepRun, answer: WorkflowBranch, input: string) {
    const links = outgoing(run.graph, step.id);
    const taken = links.find((connection) => connection.branch === answer);
    const other = links.find((connection) => connection.branch !== answer);
    patch(stepRun, { status: "done", answer, output: input, finishedAt: deps.now(), waitingFor: undefined, busySince: undefined });
    upsert(run, stepRun);
    run.currentStepId = step.id;
    const kept = reachable(run.graph, taken?.to);
    for (const id of reachable(run.graph, other?.to)) {
      const skipped = stepById(run.graph, id);
      if (kept.has(id) || !skipped || !runnable(skipped) || run.stepRuns.some((candidate) => candidate.stepId === id)) continue;
      run.stepRuns.push({ stepId: id, status: "skipped" });
    }
    saveRun(run);
    next(run, step, stepRun);
  }

  function runWait(run: WorkflowRun, step: Extract<WorkflowStep, { kind: "wait" }>, from: string | undefined) {
    const stepRun = stepRunOf(run, step.id, from);
    const now = deps.now();
    const resumeAt = stepRun.resumeAt ?? now + step.minutes * 60_000;
    patch(stepRun, { status: "waiting", waitingFor: "time", resumeAt, startedAt: stepRun.startedAt ?? now, output: previousOutput(run, stepRun) ?? "" });
    saveStep(run, stepRun);
    deps.runState(run.runId, "waiting", WORKFLOW_TIME_WAIT);
    arm(run.runId, resumeAt, () => resumeWait(run.runId, step.id));
  }

  function resumeWait(runId: string, stepId: string) {
    const run = fresh(runId);
    const step = run && stepById(run.graph, stepId);
    const stepRun = run?.stepRuns.find((candidate) => candidate.stepId === stepId);
    if (!run || !step || !stepRun || stepRun.status !== "waiting" || stepRun.waitingFor !== "time") return;
    patch(stepRun, { status: "done", waitingFor: undefined, finishedAt: deps.now() });
    saveStep(run, stepRun);
    deps.runState(runId, "working");
    next(run, step, stepRun);
  }

  function runPost(run: WorkflowRun, step: Extract<WorkflowStep, { kind: "post" }>, from: string | undefined) {
    const stepRun = stepRunOf(run, step.id, from);
    const input = previousOutput(run, stepRun) ?? "";
    const plan = workflowPost(step, input);
    if (!plan) return fail(run, stepRun, step, "delivery_failed", "Check the message, the title length and the list of items.");
    patch(stepRun, { status: "running", startedAt: stepRun.startedAt ?? deps.now(), waitingFor: undefined, output: plan.output });
    saveStep(run, stepRun);
    deliver(run, step, stepRun, plan.output, plan.items);
  }

  function deliver(run: WorkflowRun, step: WorkflowStep, stepRun: WorkflowStepRun, output: string, items = [output]) {
    const routineRun = deps.routineRun(run.runId);
    if (!routineRun) return halt(run, "stopped", "run_stopped", "The run is gone.");
    const board = step.kind === "post" && step.destination === "board";
    const spending = step.kind === "post" && step.destination === "spending";
    const batch = step.kind === "post" && step.each !== undefined;
    const receipts = stepRun.itemReceipts ?? {};
    const failed = (reason: string) => fail(run, stepRun, step, "delivery_failed", reason);
    if (board && (routineRun.access === "read-and-draft" || !deps.boardTodo)) return failed("This workflow cannot add tasks to the Board.");
    if (spending && (routineRun.eventSource !== "run" || !deps.spendingNote)) return failed("Only a run that needs a look can get a cause in Spending.");
    if (!output.trim()) return failed("The message is empty. Check the input and the message text.");
    const deadline = (stepRun.finishedAt ?? stepRun.startedAt ?? deps.now()) + BUSY_MAX_MS;
    const timeout = () => failed("The chat did not accept the message within 3 hours.");
    if (deadline <= deps.now()) return timeout();
    arm(run.runId, deadline, timeout);
    const pending = timers.get(run.runId);
    const remaining = items.map((_, i) => i).filter((i) => !receipts[i]);
    const active = new Set<number>();
    const current = () => timers.get(run.runId) === pending && fresh(run.runId)?.currentStepId === step.id;
    function receive(i: number, receipt: string) {
      if (!active.delete(i) || !current()) return;
      if (!receipt) return failed("The action has no receipt. Check the destination.");
      if (batch) {
        receipts[i] = receipt;
        stepRun.itemReceipts = receipts;
        saveStep(run, stepRun);
      } else {
        stepRun.postedMessageId = receipt;
      }
      dispatch();
    }
    function dispatch() {
      while (remaining.length && active.size < 4 && current()) {
        const i = remaining.shift()!;
        active.add(i);
        const key = batch ? `${step.id}[${i}]` : step.id;
        try {
          if (board) receive(i, deps.boardTodo!(routineRun!, key, items[i]!));
          else if (spending) receive(i, deps.spendingNote!(routineRun!, run.event, items[i]!));
          else deps.post(routineRun!, key, items[i]!, (id) => receive(i, id), saidIn(run, stepRun));
        } catch (error) {
          if (current()) return failed(isPublicError(error) ? error.message : "The destination refused this action.");
          throw error;
        }
      }
      if (active.size || remaining.length || !current()) return;
      disarm(run.runId);
      if (step.kind !== "post") return finish(run, output);
      patch(stepRun, { status: "done", finishedAt: deps.now() });
      saveStep(run, stepRun);
      deps.runState(run.runId, "working");
      next(run, step, stepRun);
    }
    dispatch();
    if (timers.get(run.runId) === pending) deps.runState(run.runId, "waiting", WORKFLOW_DELIVERY_WAIT);
  }

  function resume(run: WorkflowRun) {
    const stepRun = run.currentStepId === undefined ? undefined : run.stepRuns.find((candidate) => candidate.stepId === run.currentStepId);
    const step = stepRun && stepById(run.graph, stepRun.stepId);
    if (!stepRun || !step) return enter(run, run.startStepId, run.input?.fromStepId);
    if (stepRun.status === "done") return next(run, step, stepRun);
    if (stepRun.status === "waiting" && step.kind === "wait" && stepRun.resumeAt !== undefined) {
      deps.runState(run.runId, "waiting", WORKFLOW_TIME_WAIT);
      return arm(run.runId, Math.max(stepRun.resumeAt, deps.now()), () => resumeWait(run.runId, step.id));
    }
    if (stepRun.status === "waiting" && stepRun.waitingFor === "bot") {
      deps.runState(run.runId, "waiting", workflowBotWait(deps.botName(stepRun.botId ?? "") ?? "the bot"));
      return arm(run.runId, deps.now(), () => again(run.runId, step.id));
    }
    if (stepRun.status === "running" && step.kind === "post") return enter(run, step.id, stepRun.fromStepId);
    if (holdsTurn(stepRun)) {
      patch(stepRun, { busySince: undefined });
      if ((stepRun.attempts ?? 0) < STEP_ATTEMPTS) return enter(run, step.id, stepRun.fromStepId, true);
      return fail(run, stepRun, step, "restart_cut", "Seira restarted while this step was running.");
    }
    halt(run, "failed", "turn_failed", stepRun.error ?? "The step did not finish.");
  }

  return {
    async start(routineRun, threadId, onDispatchError) {
      const existing = store.run(routineRun.id);
      if (!retryMatches(routineRun, existing)) return onDispatchError(RETRY_INCOMPLETE);
      if (existing) {
        if (existing.status !== "active") return onDispatchError("This workflow run already ended.");
        if (existing.threads[routineRun.botId] === undefined) {
          existing.threads[routineRun.botId] = threadId;
          saveRun(existing);
        }
        resume(existing);
        return;
      }
      const workflow = routineRun.workflowId === undefined ? null : store.workflow(routineRun.workflowId);
      if (!workflow) return onDispatchError("This routine's workflow is gone");
      const problem = runnableProblem(workflow, { botName: deps.botName });
      if (problem) return onDispatchError(problem.message);
      const graph = structuredClone({ steps: workflow.steps, connections: workflow.connections });
      const refused = withRunBot(graph, routineRun);
      if (refused) return onDispatchError(refused);
      const now = deps.now();
      const fromEvent = routineRun.triggerSource === "webhook" && routineRun.webhookId !== undefined;
      const start = startSteps(graph)[0]!;
      const event = fromEvent || routineRun.checkKey !== undefined ? routineRun.prompt : undefined;
      const input = start.kind === "input" ? workflowInputText(routineRun.workflowInput ?? event ?? "") : event?.slice(0, MAX_EVENT_CHARS);
      if (input === null) return onDispatchError("The workflow input is too long or too complex. Send fewer fields.");
      const run: WorkflowRun = {
        runId: routineRun.id, workflowId: workflow.id, routineId: routineRun.routineId, workflowName: workflow.name, status: "active", graph,
        ...(routineRun.workflowRoomId !== undefined ? { workflowRoomId: routineRun.workflowRoomId } : {}),
        start: fromEvent
          ? { kind: routineRun.eventSource === "app" || routineRun.eventSource === "run" ? routineRun.eventSource : "webhook", id: routineRun.webhookId! }
          : { kind: routineRun.manual ? "manual" : "schedule", id: routineRun.routineId },
        ...(input ? { event: input } : {}),
        botIds: botIdsOf(graph), startStepId: start.id, threads: { [routineRun.botId]: threadId }, stepRuns: [], createdAt: now, updatedAt: now,
      };
      saveRun(run);
      enter(run, run.startStepId, undefined);
    },

    prepareFrom(routineRun, from, stepId, workflow) {
      const graph = structuredClone({ steps: workflow.steps, connections: workflow.connections });
      const refused = withRunBot(graph, routineRun);
      if (refused) throw new PublicError(refused, 409);
      const start = stepById(graph, stepId);
      if (!start || !runnable(start)) throw new PublicError("That step is no longer in the workflow.", 409);
      const old = from.stepRuns.find((candidate) => candidate.stepId === stepId);
      const giver = old?.fromStepId === undefined ? undefined : from.stepRuns.find((candidate) => candidate.stepId === old.fromStepId);
      const givenIn = saidIn(from, giver);
      const downstream = reachable(graph, stepId);
      const carried = from.stepRuns
        .filter((candidate) => (candidate.status === "done" || candidate.status === "skipped") && !downstream.has(candidate.stepId) && stepById(graph, candidate.stepId) !== undefined)
        .map((candidate): WorkflowStepRun => ({ ...candidate, carried: true }));
      if (start.kind === "post" && start.each !== undefined && old?.status === "failed" && old.itemReceipts) {
        const before = stepById(from.graph, stepId);
        const prior = deps.routineRun(from.runId);
        const sameTarget = prior && prior.routineId === routineRun.routineId && prior.botId === routineRun.botId
          && prior.target === routineRun.target && prior.groupId === routineRun.groupId
          && prior.workflowRoomId === routineRun.workflowRoomId && prior.resultsThreadId === routineRun.resultsThreadId;
        if (sameTarget && from.workflowId === workflow.id && before?.kind === "post" && before.each === start.each
            && before.destination === start.destination && before.text === start.text && old.output !== undefined
            && workflowPost(start, giver?.output ?? "")?.output === old.output) {
          carried.push({ stepId, status: "waiting", fromStepId: old.fromStepId, itemReceipts: { ...old.itemReceipts } });
        }
      }
      const now = Math.max(deps.now(), from.createdAt + 1);
      const run: WorkflowRun = {
        runId: routineRun.id, workflowId: workflow.id, routineId: routineRun.routineId, workflowName: workflow.name, status: "active", graph,
        ...(routineRun.workflowRoomId !== undefined ? { workflowRoomId: routineRun.workflowRoomId } : {}),
        botIds: botIdsOf(graph), startStepId: stepId, fromRunId: from.runId,
        ...(from.start === undefined ? {} : { start: from.start }),
        ...(from.event !== undefined && stepId === from.startStepId ? { event: from.event } : {}),
        ...(old?.fromStepId === undefined ? {} : { input: { fromStepId: old.fromStepId, output: giver?.output ?? "", ...(givenIn === undefined ? {} : { threadId: givenIn }) } }),
        threads: {}, stepRuns: carried, createdAt: now, updatedAt: now,
      };
      store.putRun(run);
      publish(run);
    },

    routineRunChanged(routineRun) {
      if (routineRun.workflowId === undefined || PENDING_ROUTINE_STATUSES.has(routineRun.status)) return;
      const run = fresh(routineRun.id);
      if (!run) return;
      const limit = routineRun.errorCode === "routines.server.overLimit";
      halt(run, routineRun.status === "failed" ? "failed" : "stopped", limit ? "run_limit" : "run_stopped", routineRun.error ?? "The run was stopped.");
    },

    asked(threadId, attention) {
      for (const [runId, turn] of live) {
        if (turn.threadId !== threadId) continue;
        const run = fresh(runId);
        const stepRun = run?.stepRuns.find((candidate) => candidate.stepId === turn.stepId);
        if (!run || !stepRun) return;
        if (attention !== null && stepRun.status === "running") {
          patch(stepRun, { status: "waiting", waitingFor: "person", busySince: undefined });
          saveStep(run, stepRun);
          deps.runState(runId, "waiting", redactSecretsInText(attention).trim() || "Waiting for your answer");
        } else if (attention === null && stepRun.status === "waiting" && stepRun.waitingFor === "person") {
          patch(stepRun, { status: "running", waitingFor: undefined });
          saveStep(run, stepRun);
          deps.runState(runId, "working");
        }
        return;
      }
    },

    recover() {
      const active = store.activeRuns();
      const activeIds = new Set(active.map((row) => row.runId));
      for (const run of deps.runs()) {
        if (run.workflowRetry && (run.status === "running" || run.status === "waiting") && !activeIds.has(run.id)) {
          deps.runState(run.id, "failed", RETRY_INCOMPLETE);
        }
      }
      for (const row of active) {
        if (live.has(row.runId) || timers.has(row.runId)) continue;
        const routineRun = deps.routineRun(row.runId);
        if (!routineRun || FINAL_ROUTINE_STATUSES.has(routineRun.status)) {
          halt(row, routineRun?.status === "failed" ? "failed" : "stopped", "run_stopped", routineRun?.error ?? "The run ended while Seira was not running it.");
        } else if (!retryMatches(routineRun, row)) {
          halt(row, "failed", "run_stopped", RETRY_INCOMPLETE);
          deps.runState(row.runId, "failed", RETRY_INCOMPLETE);
        } else if (routineRun.status !== "queued") resume(row);
      }
      store.prune();
    },

    close() {
      for (const cancel of timers.values()) cancel();
      timers.clear();
      live.clear();
    },
  };
}

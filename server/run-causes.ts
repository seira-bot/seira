// Run reviews that bots write by themselves. While the owner keeps it on, Seira keeps the built-in workflow "Review bot
// work" and starts it for each finished run that the Spending rules flag. Kept in <data>/run-causes.json.
// Security: this runs AI with no person asking, so a run starts only for a run that finished after the owner turned it
// on, never for a review's own run, and at most RUN_REVIEW_DAY_MAX times in 24 hours whatever the workflow's rules say.
import { readFileSync } from "node:fs";
import type { TraceNode } from "../shared/usage-trace.ts";
import type { FlaggedRun, UsageFlag } from "../shared/usage-flags.ts";
import type { ModelSelection } from "../shared/wire.ts";
import { WORKFLOW_RUN_BOT, type Workflow, type WorkflowBuiltIn, type WorkflowInput } from "../shared/workflows.ts";
import { writeFileAtomic } from "./atomic.ts";
import { PublicError } from "./public-error.ts";
import type { RoutineRun } from "./routines.ts";
import type { TraceService } from "./usage-trace/service.ts";

/** The start id every review run carries, as a webhook run carries its webhook's. */
export const RUN_REVIEW_START = "run-review";
export const RUN_REVIEW_NAME = "Review bot work";
export const RUN_REVIEW_DAY_MAX = 20;
export const RUN_REVIEW_DAY_LIMIT = 5;
const CHECK_DELAY_MS = 60_000;
const NOTES_KEPT = 200;
const FIRED_KEPT = 500;
const FAILED_SHOWN = 10;
const DAY_MS = 86_400_000;

export interface RunCause { text: string; botId: string; at: number }
interface State { workflowId?: string; since?: number; fired: Array<{ id: string; at: number }>; notes: Record<string, RunCause> }

type FlaggedSince = FlaggedRun & { routineId?: string };
type ReviewEnqueue = {
  webhookId: string; webhookName: string; prompt: string; botId: string; runOn: "seira"; deliveryId: string; receivedAt: number;
  eventSource: "run"; workflowId: string; workflowInput: string;
};

export interface RunCausesDeps {
  file: string;
  now?: () => number;
  /** The owner turned run reviews and their causes on. */
  on(): boolean;
  workflows(): {
    get(id: string): Workflow | null;
    create(input: WorkflowInput, creator: undefined, builtIn: WorkflowBuiltIn): Workflow;
    remove(id: string): boolean;
  } | null;
  flaggedSince(since: number): Promise<FlaggedSince[]>;
  /** The names of the tools that failed in a run. */
  failedSteps(run: FlaggedRun): Promise<string[]>;
  /** A bot a review can run on: it exists and is not hidden. */
  botReady(botId: string): boolean;
  /** Whether the AI of a step, its own model or else its bot's, can be held to a review; undefined when not known. */
  hidesOwnSkills(botId: string, own?: ModelSelection): boolean | undefined;
  enqueue(input: ReviewEnqueue): { id: string };
  log?(line: string): void;
}

const INSTRUCTION = [
  "One of your runs stood out in Spending. The input holds its numbers as JSON: what started it, how long it took and " +
    "how many tokens it used against your usual run, how little came from the cache, how full its context got, and the " +
    "names of the steps that failed. Each number named usage counts tokens.",
  "In at most five short sentences, say the most likely cause in plain words, then one concrete change to your " +
    "instructions, skills, tools or routine that would make the next run cheaper or faster. Reply with that text only.",
].join("\n\n");

/** The steps of "Review bot work": two rules a person can change, the review itself, and the post to Spending. */
export function runReviewWorkflow(): WorkflowInput {
  const at = (column: number) => ({ x: column * 280, y: 0 });
  return {
    name: RUN_REVIEW_NAME,
    steps: [
      { id: "run", kind: "input", botId: WORKFLOW_RUN_BOT, position: at(0) },
      { id: "flagged", kind: "rule", field: "flags.count", operator: "gte", value: 1, position: at(1) },
      { id: "daily", kind: "rule", field: "runsLastDay", operator: "lt", value: RUN_REVIEW_DAY_LIMIT, position: at(2) },
      { id: "review", kind: "bot", botId: WORKFLOW_RUN_BOT, instruction: INSTRUCTION, access: "read-and-draft", position: at(3) },
      { id: "spending", kind: "post", destination: "spending", position: at(4) },
    ],
    connections: [
      { id: "c1", from: "run", to: "flagged" },
      { id: "c2", from: "flagged", to: "daily", branch: "yes" },
      { id: "c3", from: "daily", to: "review", branch: "yes" },
      { id: "c4", from: "review", to: "spending" },
    ],
  };
}

const round = (value: number, places = 1) => Math.round(value * 10 ** places) / 10 ** places;
const minutes = (ms: number) => round(ms / 60_000);

function flagFacts(flag: UsageFlag): Record<string, unknown> {
  switch (flag.kind) {
    case "long": return { kind: flag.kind, minutes: minutes(flag.durationMs), usualMinutes: minutes(flag.medianMs) };
    case "heavy": return { kind: flag.kind, usage: flag.tokens, usualUsage: flag.median };
    case "errors": return { kind: flag.kind, failedTools: flag.toolErrors, tools: flag.tools, endedWithError: flag.endedWithError };
    case "cache": return { kind: flag.kind, cachedShare: round(flag.cachedShare, 2), promptUsage: flag.input };
    case "context": return { kind: flag.kind, contextShare: round(flag.share, 2) };
  }
}

/** What a review gets: numbers and step names, never chat text. A run a person started is "a message", not its words.
 * Token counts are named `usage`: the workflow input hides every field whose name holds "token".
 * `runsLastDay`: the runs sent to the workflow in the 24 hours before this one. */
export function reviewEvent(run: FlaggedSince, failedSteps: readonly string[], runsLastDay: number): string {
  return JSON.stringify({
    run: {
      id: run.id, bot: run.botName, startedBy: run.source === "routine" ? `routine ${JSON.stringify(run.title)}` : "a message",
      startedAt: new Date(run.startedAt).toISOString(), ...(run.timed ? { minutes: minutes(run.durationMs) } : {}), usage: run.tokens,
      ...(run.costUsd !== null ? { costUsd: round(run.costUsd, 4) } : {}), failedSteps: failedSteps.slice(0, FAILED_SHOWN),
    },
    flags: { count: run.flags.length, list: run.flags.map(flagFacts) },
    runsLastDay,
  });
}

function parse(text: string): State {
  const value: unknown = JSON.parse(text);
  const state: State = { fired: [], notes: {} };
  if (!value || typeof value !== "object" || Array.isArray(value)) return state;
  const raw = value as Record<string, unknown>;
  if (typeof raw.workflowId === "string" && raw.workflowId) state.workflowId = raw.workflowId;
  if (typeof raw.since === "number" && Number.isFinite(raw.since)) state.since = raw.since;
  if (Array.isArray(raw.fired)) {
    state.fired = raw.fired.filter((one): one is { id: string; at: number } =>
      Boolean(one) && typeof one.id === "string" && typeof one.at === "number");
  }
  if (raw.notes && typeof raw.notes === "object" && !Array.isArray(raw.notes)) {
    for (const [id, note] of Object.entries(raw.notes as Record<string, unknown>)) {
      const one = note as Partial<RunCause> | null;
      if (one && typeof one.text === "string" && typeof one.botId === "string" && typeof one.at === "number") state.notes[id] = { text: one.text, botId: one.botId, at: one.at };
    }
  }
  return state;
}

export function createRunCauses(deps: RunCausesDeps) {
  const now = deps.now ?? Date.now;
  let state: State | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let checking: Promise<void> | null = null;

  const read = (): State => {
    if (state) return state;
    try { state = parse(readFileSync(deps.file, "utf8")); } catch { state = { fired: [], notes: {} }; }
    return state;
  };
  const save = (next: State) => {
    writeFileAtomic(deps.file, JSON.stringify(next), { mode: 0o600 });
    state = next;
  };

  /** Keeps "Review bot work" from the moment the owner turns causes on; a later run starts from then. */
  function enable(): string {
    const workflows = deps.workflows();
    if (!workflows) throw new PublicError("Workflows are unavailable.", 503);
    const current = read();
    const kept = current.workflowId ? workflows.get(current.workflowId) : null;
    const workflow = kept?.builtIn === "run-review" ? kept : workflows.create(runReviewWorkflow(), undefined, "run-review");
    save({ ...current, workflowId: workflow.id, since: kept ? current.since ?? now() : now() });
    return workflow.id;
  }

  function disable(): void {
    const current = read();
    if (current.workflowId) deps.workflows()?.remove(current.workflowId);
    const { workflowId: _workflowId, since: _since, ...rest } = current;
    save(rest);
  }

  async function check(): Promise<void> {
    const current = read();
    const workflow = current.workflowId ? deps.workflows()?.get(current.workflowId) : null;
    if (!deps.on() || !workflow || current.since === undefined) return;
    const at = now();
    const fired = current.fired.filter((one) => one.at > at - 2 * DAY_MS);
    const seen = new Set(fired.map((one) => one.id));
    const runs = await deps.flaggedSince(Math.max(current.since, at - DAY_MS));
    const steps = workflow.steps.filter((step) => step.kind === "bot");
    for (const run of runs) {
      if (seen.has(run.id) || run.routineId === RUN_REVIEW_START) continue;
      // Every review would be refused, so it neither starts nor counts towards the day.
      if (steps.some((step) => deps.hidesOwnSkills(step.botId === WORKFLOW_RUN_BOT ? run.botId : step.botId, step.modelSelection) === false)) continue;
      const lastDay = fired.filter((one) => one.at > at - DAY_MS).length;
      if (lastDay >= RUN_REVIEW_DAY_MAX) break;
      seen.add(run.id);
      // Counted before it starts: a run whose bot is not ready or whose start fails is not tried again.
      fired.push({ id: run.id, at });
      if (!deps.botReady(run.botId)) continue;
      try {
        const event = reviewEvent(run, await deps.failedSteps(run), lastDay);
        deps.enqueue({
          webhookId: RUN_REVIEW_START, webhookName: RUN_REVIEW_NAME, prompt: event, botId: run.botId, runOn: "seira", deliveryId: run.id,
          receivedAt: at, eventSource: "run", workflowId: workflow.id, workflowInput: event,
        });
      } catch (error) {
        deps.log?.(`run reviews: could not start a review: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    save({ ...read(), fired: fired.slice(-FIRED_KEPT) });
  }

  /** Checks a minute after the last finished turn, so a burst of turns is one check. */
  function noteTurn(): void {
    if (!deps.on()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      checking = (checking ?? Promise.resolve()).then(check).catch((error: unknown) => {
        deps.log?.(`run reviews: check failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, CHECK_DELAY_MS);
    timer.unref?.();
  }

  /** The post to Spending: keeps the review's text as the cause of the run its event names. Returns that run's id. */
  function note(run: Pick<RoutineRun, "botId" | "eventSource">, event: string | undefined, text: string): string {
    let id: unknown;
    try { id = (JSON.parse(event ?? "") as { run?: { id?: unknown } }).run?.id; } catch { id = undefined; }
    if (run.eventSource !== "run" || typeof id !== "string" || !id) throw new PublicError("Only a run that needs a look can get a cause in Spending.", 409);
    const current = read();
    const notes = Object.entries({ ...current.notes, [id]: { text: text.trim(), botId: run.botId, at: now() } })
      .sort(([, a], [, b]) => b.at - a.at).slice(0, NOTES_KEPT);
    save({ ...current, notes: Object.fromEntries(notes) });
    return id;
  }

  const causeOf = (runId: string): RunCause | null => read().notes[runId] ?? null;

  function close(): void {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  return { enable, disable, check, noteTurn, note, causeOf, close, workflowId: () => read().workflowId ?? null };
}

export type RunCauses = ReturnType<typeof createRunCauses>;

/** What a review reads from Spending's traces, once the ledger is on disk: the flagged runs and the tools that failed in one. */
export function runCauseFacts(traces: Pick<TraceService, "flaggedSince" | "detail">, flush: () => Promise<void>): Pick<RunCausesDeps, "flaggedSince" | "failedSteps"> {
  return {
    async flaggedSince(since) {
      await flush();
      return traces.flaggedSince(since);
    },
    async failedSteps(run) {
      const found = await traces.detail(run.id, run.startedAt, () => true);
      const names: string[] = [];
      const visit = (node: TraceNode) => {
        if (node.kind === "tool" && node.status === "error" && !names.includes(node.name)) names.push(node.name);
        if (node.kind === "turn" || node.kind === "group") node.children.forEach(visit);
      };
      found?.turns.forEach(visit);
      return names;
    },
  };
}

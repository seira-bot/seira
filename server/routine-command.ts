import { randomUUID } from "node:crypto";
import { z } from "zod";

import { TurnNotStartedError, type TurnStartResult } from "./contracts.ts";
import { PublicError } from "./public-error.ts";
import { ownsThread } from "./routine-step-threads.ts";
import type { RoutineRun } from "./routines.ts";
import type { WorkshopCall } from "./skill-workshop/host.ts";

export interface AutomationCommand {
  instruction: string;
  offset: number;
  stepId?: string;
}

export interface AutomationTurn {
  prompt: string;
  automationCommand?: AutomationCommand;
}

const range = z.object({ offset: z.number().int().nonnegative(), length: z.number().int().positive() });
export type InstructionRange = z.infer<typeof range>;

export function commandRange(instruction: string, offset = 0): InstructionRange | undefined {
  return instruction.trimStart().startsWith("/") ? { offset, length: instruction.length } : undefined;
}

export function expandAutomationCommand(text: string, { instruction, offset }: AutomationCommand, expanded: string): string {
  if (!text.startsWith(instruction, offset)) throw new PublicError("The automation instructions changed. Review the run before trying again.", 409);
  return text.slice(0, offset) + expanded + text.slice(offset + instruction.length);
}

const key = z.string().min(1);
const call = z.object({ name: key, sha256: key, revision: key, context: z.string() });
const receipt = z.object({
  event: key, stepId: key.optional(), botId: key, threadId: key, generation: key, revision: key, destination: key,
  status: z.enum(["sending", "accepted", "refused", "unknown"]), turnId: z.string().optional(), calls: z.array(call).optional(),
});
const commandState = z.object({ version: z.literal(1), source: range.optional(), receipts: z.array(receipt) });
export type CommandState = z.infer<typeof commandState>;
type Receipt = z.infer<typeof receipt>;
export type CommandAttempt = Pick<Receipt, "stepId" | "botId" | "threadId" | "generation" | "revision" | "destination"> & { calls?: readonly WorkshopCall[] };
export type CommandAccepted = (botId: string, threadId: string, calls: readonly WorkshopCall[], event: string) => void;

export function pendingCommand(source: InstructionRange | undefined): CommandState | undefined {
  return source && { version: 1, source, receipts: [] };
}

const openRuns = z.record(z.string(), z.enum(["queued", "running", "waiting"]));
export type OpenCommandRuns = z.infer<typeof openRuns>;

/** The runs as routines.json holds them. A reader unaware of the delivery protocol must see a terminal run, never a job it
 * can requeue. What each one was stands beside the list, under a key such a reader drops with its first save, so that a
 * run it has shown as ended stays ended: the person may have run it again since. */
export function runsOnDisk(runs: RoutineRun[]): { runs: RoutineRun[]; openCommandRuns?: OpenCommandRuns } {
  let saved: RoutineRun[] | undefined;
  const open: OpenCommandRuns = {};
  for (let index = 0; index < runs.length; index++) {
    const run = runs[index]!;
    if (!run.command || (run.status !== "queued" && run.status !== "running" && run.status !== "waiting")) continue;
    saved ??= runs.slice();
    saved[index] = { ...run, status: "failed" };
    open[run.id] = run.status;
  }
  return saved ? { runs: saved, openCommandRuns: open } : { runs };
}

/** Opens the runs `runsOnDisk` had closed for the file. */
export function reopenCommandRuns(runs: readonly RoutineRun[], open: unknown): void {
  const { data } = openRuns.safeParse(open);
  if (data) for (const run of runs) if (run.command && Object.hasOwn(data, run.id)) run.status = data[run.id]!;
}

const ENDED_ELSEWHERE = "An older version of Seira was open meanwhile and showed this run as failed, so it was not carried on. Run it again if you still need it.";

/** Says why a run is over that an older version has shown as failed: that version gave it no reason and no end. */
export function explainEndedElsewhere(run: RoutineRun): boolean {
  if (!run.command || run.status !== "failed" || run.finishedAt !== undefined) return false;
  Object.assign(run, { error: commandProblem(run) ?? ENDED_ELSEWHERE, finishedAt: run.startedAt ?? run.createdAt } satisfies Partial<RoutineRun>);
  return true;
}

export function restoreCommand(run: RoutineRun): void {
  if (run.command === undefined) return;
  const parsed = commandState.safeParse(run.command);
  if (!parsed.success || (parsed.data.source && (!run.prompt || parsed.data.source.offset + parsed.data.source.length > run.prompt.length))) {
    throw new Error("Unsupported routine command delivery record");
  }
  run.command = parsed.data;
  for (const item of run.command.receipts) {
    if (item.status !== "sending") continue;
    item.status = "unknown";
    delete item.calls;
  }
}

export function commandProblem(run: RoutineRun, stepId?: string): string | undefined {
  const status = run.command?.receipts.find((item) => item.stepId === stepId)?.status ?? "pending";
  if (status === "pending" || status === "refused") return undefined;
  return status === "accepted"
    ? "The AI received this command. Check what it did before starting another run."
    : "The AI may have received this command. Check what it did before starting another run.";
}

export function projectCommands(run: RoutineRun, onAccepted: CommandAccepted | undefined): boolean {
  if (!onAccepted || !run.command) return false;
  let changed = false;
  for (const item of run.command.receipts) {
    if (item.status !== "accepted" || !item.calls) continue;
    try {
      onAccepted(item.botId, item.threadId, item.calls, item.event);
      delete item.calls;
      changed = true;
    } catch {
      console.error("routines: could not save command usage; it will be reconciled at startup");
    }
  }
  return changed;
}

export async function deliverCommand<T extends TurnStartResult>(
  run: RoutineRun, attempt: CommandAttempt, send: () => Promise<T>, save: () => void, onAccepted: CommandAccepted | undefined,
  current: () => boolean,
): Promise<T> {
  const { botId, threadId, stepId, revision, destination, generation, calls } = attempt;
  if (run.status !== "running" || !ownsThread(run, threadId) || (stepId === undefined
    ? run.workflowId !== undefined || !run.command?.source || run.botId !== botId
    : run.workflowId === undefined)) throw new PublicError("This command no longer belongs to an active run.", 409);
  const blocked = commandProblem(run, stepId);
  if (blocked) throw new PublicError(blocked, 409);
  const command: CommandState = run.command ??= { version: 1, receipts: [] };
  const index = command.receipts.findIndex((item) => item.stepId === stepId);
  const prior = command.receipts[index];
  if (prior && (prior.botId !== botId || prior.threadId !== threadId || prior.revision !== revision || prior.destination !== destination)) {
    throw new PublicError("The command or its destination changed. Review it before starting another run.", 409);
  }
  const item = receipt.parse({ event: prior?.event ?? randomUUID(), stepId, botId, threadId, revision, destination, generation, status: "sending", calls: calls?.length ? calls : undefined });
  if (prior) command.receipts[index] = item;
  else command.receipts.push(item);
  try {
    save();
  } catch (error) {
    if (prior) command.receipts[index] = prior;
    else command.receipts.pop();
    throw error;
  }
  let result: T;
  try {
    result = await send();
  } catch (error) {
    if (!current()) throw error;
    item.status = error instanceof TurnNotStartedError ? "refused" : "unknown";
    delete item.calls;
    save();
    throw error;
  }
  const finish = (accepted: boolean) => {
    if (!current()) return;
    item.status = accepted ? "accepted" : "unknown";
    item.turnId = result.turnId;
    if (!accepted) delete item.calls;
    save();
    if (accepted && projectCommands(run, onAccepted)) save();
  };
  // Keep the durable sending claim until actual admission. Waiting here would block the host from wiring turn events.
  if (result.admission) {
    void result.admission.then(finish, () => finish(false)).catch(() => {
      console.error("routines: could not save command acknowledgement");
    });
  } else finish(true);
  return result;
}

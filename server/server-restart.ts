import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import type { ServerRestartOutcome, ServerRestartRequest, ServerRestartStatus, ServerRestartWait } from "../shared/server-restart.ts";
import { adminActionRecordedStrictly, flushAdminActivity, recordAdminAction, type AdminActor } from "./admin-activity.ts";
import { writeFileDurably } from "./atomic.ts";
import { STABLE_RUN_MS } from "./restart.ts";
import { LIFECYCLE_HOLD_TEXT, turnCount, type LifecycleHold, type ServerLifecycle } from "./server-lifecycle.ts";

const REQUEST_FILE = "server-restart-request.json";
/** A process still running this long after its restart began did not restart. */
export const RESTART_STALL_MS = 5 * 60_000;

export function serverRestartStatus(input: {
  offered: boolean;
  startedAt: number;
  now: number;
  hold: LifecycleHold | null;
  activeTurns: number;
  lastRequest?: ServerRestartOutcome;
}): ServerRestartStatus {
  if (!input.offered) return { offered: false, startedAt: input.startedAt };
  const tooSoon = input.now - input.startedAt < STABLE_RUN_MS;
  const wait: ServerRestartWait | undefined = input.hold ?? (tooSoon ? "too-soon" : undefined);
  return {
    offered: true,
    startedAt: input.startedAt,
    activeTurns: input.activeTurns,
    ...(wait ? { wait } : {}),
    ...(wait === "too-soon" ? { retryAt: input.startedAt + STABLE_RUN_MS } : {}),
    ...(input.lastRequest ? { lastRequest: input.lastRequest } : {}),
  };
}

export interface ServerRestarter {
  status(): Promise<ServerRestartStatus>;
  /** One request, made for `actor`: the HTTP status to answer and its body. */
  request(actor: AdminActor, body?: ServerRestartRequest): Promise<{ status: number; body: Record<string, unknown> }>;
  /** True while a restart outcome is not recorded: one in memory or being written, a record of an earlier process that is
   * not decided yet, or a record that is unreadable or invalid. The restart guard and the turn guard both read this. */
  recoveryOpen(): boolean;
}

type RestartResult = ServerRestartOutcome["result"];

interface PendingRestart {
  id: string;
  at: number;
  startedAt: number;
  actor: AdminActor;
  interrupt?: boolean;
  /** Written just before this process stops for the request: the next process that finds it was started by the restart. */
  stopping?: true;
  /** Set once the outcome is known but its activity row could not be written yet. */
  result?: RestartResult;
}

type DecidedRestart = PendingRestart & { result: RestartResult };

/** `missing`: there is no recovery record. `invalid`: there is one and it does not parse or does not fit the schema.
 * `unreadable`: there is one and reading it failed (an I/O error). A record that is invalid or unreadable is kept as it is,
 * never overwritten, and the server counts as unknown until it reads again. */
export type PendingRead = { state: "missing" } | { state: "invalid" } | { state: "unreadable" } | { state: "ok"; pending: PendingRestart };

export function readPending(dataDir: string): PendingRead {
  let text: string;
  try {
    text = readFileSync(join(dataDir, REQUEST_FILE), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "missing" } : { state: "unreadable" };
  }
  try {
    const value = JSON.parse(text) as Partial<PendingRestart> | null;
    if (!value || typeof value.id !== "string" || typeof value.at !== "number" || typeof value.startedAt !== "number" || !value.actor || typeof value.actor !== "object") return { state: "invalid" };
    const result = value.result === "restarted" || value.result === "failed" ? value.result : undefined;
    return { state: "ok", pending: { id: value.id, at: value.at, startedAt: value.startedAt, actor: value.actor, ...(value.stopping === true ? { stopping: true } : {}), ...(result ? { result } : {}) } };
  } catch {
    return { state: "invalid" };
  }
}

/** True while a restart's recovery record can't be confirmed (unreadable or invalid), or holds an outcome whose activity rows
 * are not written yet. No lifecycle action starts until it is resolved. */
export function restartRecoveryOpen(dataDir: string): boolean {
  const read = readPending(dataDir);
  return read.state === "unreadable" || read.state === "invalid" || (read.state === "ok" && read.pending.result !== undefined);
}

const writePending = (dataDir: string, pending: PendingRestart) => writeFileDurably(join(dataDir, REQUEST_FILE), JSON.stringify(pending), { mode: 0o600 });
/** Best effort: a request file left behind is decided again by the next process, and its rows are not written twice. */
function forgetPending(dataDir: string): void {
  try {
    rmSync(join(dataDir, REQUEST_FILE), { force: true });
  } catch {}
}

const REQUEST_ACTION = "restart.server";
const OUTCOME_ACTION: Record<RestartResult, string> = { restarted: "restart.server-done", failed: "restart.server-failed" };
const OUTCOME_ACTIONS = Object.values(OUTCOME_ACTION);

/** Writes a row of this request unless the log already has one of `actions` for it, from before a crash. */
async function recordOnce(dataDir: string, pending: PendingRestart, action: string, actions: readonly string[]): Promise<void> {
  if (adminActionRecordedStrictly(dataDir, pending.id, actions)) return;
  await recordAdminAction(dataDir, { category: "config", action, target: { kind: "server", id: pending.id }, actor: pending.actor });
}

/** The outcome goes into the request file first, so a crash at any later step leaves the same outcome to record. Then the
 * request's rows: the request row too, when a crash came between the request file and its row. The request file goes only
 * once both rows are on disk; when a row can't be written, the file keeps the outcome, and a later try records it. */
async function recordOutcome(dataDir: string, decided: DecidedRestart): Promise<boolean> {
  try {
    writePending(dataDir, decided);
  } catch {}
  try {
    await recordOnce(dataDir, decided, REQUEST_ACTION, [REQUEST_ACTION]);
    await recordOnce(dataDir, decided, OUTCOME_ACTION[decided.result], OUTCOME_ACTIONS);
  } catch {
    return false;
  }
  forgetPending(dataDir);
  return true;
}

/** How the restart that an earlier process accepted ended, decided once: it restarted when that process stopped for it;
 * it failed when that process ended any other way (a crash, a kill, the host's restart). */
function decide(read: PendingRead, startedAt: number): DecidedRestart | null {
  if (read.state !== "ok") return null;
  const { pending } = read;
  if (pending.result) return { ...pending, result: pending.result };
  if (pending.startedAt === startedAt) return null;
  return { ...pending, result: pending.stopping ? "restarted" : "failed" };
}

export function createServerRestarter(options: {
  desktopManaged: boolean;
  managed: boolean;
  launcher: boolean;
  dataDir: string;
  lifecycle: ServerLifecycle;
  activeTurns(): number;
  restart(): void;
  startedAt?: number;
  now?: () => number;
  delayMs?: number;
}): ServerRestarter {
  const { lifecycle, dataDir } = options;
  const now = options.now ?? Date.now;
  const startedAt = options.startedAt ?? Math.round(performance.timeOrigin);
  const offered = options.launcher && !options.desktopManaged && !options.managed;
  let lastRequest: ServerRestartOutcome | undefined;
  /** An outcome whose activity row is not on disk yet. */
  let unrecorded: DecidedRestart | null = null;

  let settling: { id: string; done: Promise<void> } | null = null;
  /** One outcome write at a time, and one per request, so two status reads never write the same row twice. */
  function settle(decided: DecidedRestart): Promise<void> {
    if (settling?.id === decided.id) return settling.done;
    const done: Promise<void> = (settling?.done ?? Promise.resolve())
      .then(async () => {
        lastRequest = { id: decided.id, result: decided.result };
        unrecorded = (await recordOutcome(dataDir, decided)) ? null : decided;
      })
      .finally(() => {
        if (settling?.done === done) settling = null;
      });
    settling = { id: decided.id, done };
    return done;
  }

  let unreadable = false;
  function reload(): DecidedRestart | null {
    const read = readPending(dataDir);
    unreadable = read.state === "unreadable" || read.state === "invalid";
    return decide(read, startedAt);
  }
  const earlier = reload();
  const settled = earlier ? settle(earlier).catch(() => {}) : Promise.resolve();

  const turns = () => turnCount(options.activeTurns);

  async function status(): Promise<ServerRestartStatus> {
    await settled;
    if (settling) await settling.done;
    if (unreadable) {
      const again = reload();
      if (again) await settle(again);
    }
    if (unrecorded) await settle(unrecorded);
    if (!offered) return serverRestartStatus({ offered, startedAt, now: now(), hold: null, activeTurns: 0 });
    const count = turns();
    const hold = count === null || unreadable ? "unknown" : await lifecycle.hold();
    return serverRestartStatus({ offered, startedAt, now: now(), hold, activeTurns: count ?? 0, lastRequest });
  }

  async function fail(pending: PendingRestart): Promise<void> {
    if (!lifecycle.restarting()) return;
    await settle({ ...pending, result: "failed" });
    lifecycle.setRestarting(false);
  }

  async function restartNow(pending: PendingRestart): Promise<void> {
    if (!pending.interrupt && turns() !== 0) return fail(pending);
    if ((await lifecycle.holdApartFromRestart()) !== null) return fail(pending);
    try {
      writePending(dataDir, { ...pending, stopping: true });
    } catch {
      return fail(pending);
    }
    await flushAdminActivity(dataDir).catch(() => {});
    try {
      options.restart();
    } catch {
      await fail(pending);
      return;
    }
    setTimeout(() => void fail(pending), RESTART_STALL_MS).unref?.();
  }

  async function request(actor: AdminActor, body: ServerRestartRequest): Promise<{ status: number; body: Record<string, unknown> }> {
    const current = await status();
    if (!current.offered) return { status: 409, body: { error: "This server can't be restarted from the app.", code: "unavailable", status: current } };
    if (current.wait === "too-soon") return { status: 429, body: { error: "The server just started. Try again in a minute.", code: "too-soon", status: current } };
    if (current.wait) return { status: 409, body: { error: LIFECYCLE_HOLD_TEXT[current.wait], code: current.wait, status: current } };
    if (unrecorded) {
      return { status: 500, body: { error: "The last restart could not be written to the activity log. Try again in a moment.", code: "unrecorded", status: current } };
    }
    const count = turns();
    if (count === null) return { status: 409, body: { error: LIFECYCLE_HOLD_TEXT.unknown, code: "unknown", status: current } };
    if (body.id !== undefined) {
      try {
        if (adminActionRecordedStrictly(dataDir, body.id, [REQUEST_ACTION])) return { status: 409, body: { error: "That request was made before. Try again.", code: "id-used", status: current } };
      } catch {
        return { status: 409, body: { error: LIFECYCLE_HOLD_TEXT.unknown, code: "unknown", status: current } };
      }
    }
    const onDisk = readPending(dataDir).state;
    if (onDisk === "unreadable" || onDisk === "invalid") return { status: 409, body: { error: LIFECYCLE_HOLD_TEXT.unknown, code: "unknown", status: current } };
    if (count > 0 && body.interrupt !== true) {
      return { status: 409, body: { error: "A bot is still working. A restart stops its current step.", code: "working", status: current } };
    }
    // Set with no await after the count: from here on, no new bot turn starts (ServerLifecycle.turnHold).
    lifecycle.setRestarting(true);
    const pending: PendingRestart = { id: body.id ?? randomUUID(), at: now(), startedAt, actor, ...(body.interrupt ? { interrupt: true } : {}) };
    try {
      writePending(dataDir, pending);
      await recordAdminAction(dataDir, { category: "config", action: REQUEST_ACTION, target: { kind: "server", id: pending.id }, actor });
    } catch {
      // The request row may be on disk even so: the record stays, as a failure, until its rows are written.
      await settle({ ...pending, result: "failed" }).catch(() => {});
      lifecycle.setRestarting(false);
      return { status: 500, body: { error: "The restart could not be asked for: this server can't write to its data folder.", code: "unwritable", status: current } };
    }
    setTimeout(() => void restartNow(pending), options.delayMs ?? 300);
    return { status: 202, body: { status: await status(), request: pending.id } };
  }

  function recoveryOpen(): boolean {
    if (unrecorded !== null || settling !== null) return true;
    const read = readPending(dataDir);
    if (read.state === "unreadable" || read.state === "invalid") return true;
    // The record of this process's own live request has no result yet and is not open; an earlier process's record is.
    return read.state === "ok" && (read.pending.result !== undefined || read.pending.startedAt !== startedAt);
  }

  return {
    status,
    recoveryOpen,
    request: (actor, body = {}) => lifecycle.exclusive(() => request(actor, body)),
  };
}

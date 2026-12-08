import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ServerRestartOutcome, ServerRestartRequest, ServerRestartStatus, ServerRestartWait } from "../shared/server-restart.ts";
import { flushAdminActivity, recordAdminAction, type AdminActor } from "./admin-activity.ts";
import { STABLE_RUN_MS } from "./restart.ts";
import { LIFECYCLE_HOLD_TEXT, turnCount, type LifecycleHold, type ServerLifecycle } from "./server-lifecycle.ts";

const REQUEST_FILE = "server-restart-request.json";
/** A restart whose server is not back within this time did not happen as asked. */
export const RESTART_OUTCOME_WINDOW_MS = 10 * 60_000;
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
}

type RestartResult = ServerRestartOutcome["result"];

interface PendingRestart {
  id: string;
  at: number;
  startedAt: number;
  actor: AdminActor;
  interrupt?: boolean;
  /** Set once the outcome is known but its activity row could not be written yet. */
  result?: RestartResult;
}

type DecidedRestart = PendingRestart & { result: RestartResult };

function readPending(dataDir: string): PendingRestart | null {
  try {
    const value = JSON.parse(readFileSync(join(dataDir, REQUEST_FILE), "utf8")) as Partial<PendingRestart> | null;
    if (!value || typeof value.id !== "string" || typeof value.at !== "number" || typeof value.startedAt !== "number" || !value.actor || typeof value.actor !== "object") return null;
    const result = value.result === "restarted" || value.result === "failed" ? value.result : undefined;
    return { id: value.id, at: value.at, startedAt: value.startedAt, actor: value.actor, ...(result ? { result } : {}) };
  } catch {
    return null;
  }
}

const writePending = (dataDir: string, pending: PendingRestart) => writeFileSync(join(dataDir, REQUEST_FILE), JSON.stringify(pending), { mode: 0o600 });
/** Best effort: a request file left behind is decided again by the next process. */
function forgetPending(dataDir: string): void {
  try {
    rmSync(join(dataDir, REQUEST_FILE), { force: true });
  } catch {}
}

/** Writes the outcome row, and removes the request file only once the row is on disk. When the row can't be written, the
 * file keeps the outcome, so a later try, in this process or the next, records it. When even that file can't be written,
 * the next process decides the outcome again from the request. */
async function recordOutcome(dataDir: string, decided: DecidedRestart): Promise<boolean> {
  try {
    await recordAdminAction(dataDir, {
      category: "config",
      action: decided.result === "restarted" ? "restart.server-done" : "restart.server-failed",
      target: { kind: "server" },
      actor: decided.actor,
    });
  } catch {
    try {
      writePending(dataDir, decided);
    } catch {}
    return false;
  }
  forgetPending(dataDir);
  return true;
}

/** How the restart that an earlier process accepted ended, decided once: back within the window, or not. */
function decide(dataDir: string, startedAt: number, now: number): DecidedRestart | null {
  const pending = readPending(dataDir);
  if (!pending) {
    forgetPending(dataDir);
    return null;
  }
  if (pending.result) return { ...pending, result: pending.result };
  if (pending.startedAt === startedAt) return null;
  const back = startedAt - pending.at <= RESTART_OUTCOME_WINDOW_MS && now - pending.at <= RESTART_OUTCOME_WINDOW_MS;
  return { ...pending, result: back ? "restarted" : "failed" };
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

  const earlier = decide(dataDir, startedAt, now());
  const settled = earlier ? settle(earlier).catch(() => {}) : Promise.resolve();

  const turns = () => turnCount(options.activeTurns);

  async function status(): Promise<ServerRestartStatus> {
    await settled;
    if (unrecorded) await settle(unrecorded);
    if (!offered) return serverRestartStatus({ offered, startedAt, now: now(), hold: null, activeTurns: 0 });
    const count = turns();
    const hold = count === null ? "unknown" : await lifecycle.hold();
    return serverRestartStatus({ offered, startedAt, now: now(), hold, activeTurns: count ?? 0, lastRequest });
  }

  async function fail(pending: PendingRestart): Promise<void> {
    if (!lifecycle.restarting()) return;
    await settle({ ...pending, result: "failed" });
    lifecycle.setRestarting(false);
  }

  async function restartNow(pending: PendingRestart): Promise<void> {
    if (!pending.interrupt && turns() !== 0) return fail(pending);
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
    if ((current.activeTurns ?? 0) > 0 && body.interrupt !== true) {
      return { status: 409, body: { error: "A bot is still working. A restart stops its current step.", code: "working", status: current } };
    }
    const pending: PendingRestart = { id: body.id ?? randomUUID(), at: now(), startedAt, actor, ...(body.interrupt ? { interrupt: true } : {}) };
    try {
      writePending(dataDir, pending);
      await recordAdminAction(dataDir, { category: "config", action: "restart.server", target: { kind: "server" }, actor });
    } catch {
      forgetPending(dataDir);
      return { status: 500, body: { error: "The restart could not be asked for: this server can't write to its data folder.", code: "unwritable", status: current } };
    }
    lifecycle.setRestarting(true);
    setTimeout(() => void restartNow(pending), options.delayMs ?? 300);
    return { status: 202, body: { status: await status(), request: pending.id } };
  }

  return {
    status,
    request: (actor, body = {}) => lifecycle.exclusive(() => request(actor, body)),
  };
}

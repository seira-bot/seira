import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ServerRestartOutcome, ServerRestartRequest, ServerRestartStatus, ServerRestartWait } from "../shared/server-restart.ts";
import { appendAdminAction, flushAdminActivity, type AdminActor } from "./admin-activity.ts";
import { STABLE_RUN_MS } from "./restart.ts";
import { LIFECYCLE_HOLD_TEXT, type LifecycleHold, type ServerLifecycle } from "./server-lifecycle.ts";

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

interface PendingRestart {
  id: string;
  at: number;
  startedAt: number;
  actor: AdminActor;
  interrupt?: boolean;
}

function readPending(dataDir: string): PendingRestart | null {
  try {
    const value = JSON.parse(readFileSync(join(dataDir, REQUEST_FILE), "utf8")) as Partial<PendingRestart> | null;
    if (!value || typeof value.id !== "string" || typeof value.at !== "number" || typeof value.startedAt !== "number" || !value.actor || typeof value.actor !== "object") return null;
    return { id: value.id, at: value.at, startedAt: value.startedAt, actor: value.actor };
  } catch {
    return null;
  }
}

const forgetPending = (dataDir: string) => rmSync(join(dataDir, REQUEST_FILE), { force: true });

/** Records how the restart that the last process accepted ended. The request file goes only once the row is on disk, so a
 * crash in between records the outcome again rather than never. */
async function settlePending(dataDir: string, startedAt: number, now: number): Promise<ServerRestartOutcome | undefined> {
  const pending = readPending(dataDir);
  if (!pending || pending.startedAt === startedAt) {
    if (!pending) forgetPending(dataDir);
    return undefined;
  }
  const back = startedAt - pending.at <= RESTART_OUTCOME_WINDOW_MS && now - pending.at <= RESTART_OUTCOME_WINDOW_MS;
  appendAdminAction(dataDir, { category: "config", action: back ? "restart.server-done" : "restart.server-failed", target: { kind: "server" }, actor: pending.actor });
  await flushAdminActivity(dataDir).catch(() => {});
  forgetPending(dataDir);
  return { id: pending.id, result: back ? "restarted" : "failed" };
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
  const settled = settlePending(dataDir, startedAt, now()).then((outcome) => { lastRequest = outcome; }, () => {});

  async function status(): Promise<ServerRestartStatus> {
    await settled;
    if (!offered) return serverRestartStatus({ offered, startedAt, now: now(), hold: null, activeTurns: 0 });
    return serverRestartStatus({ offered, startedAt, now: now(), hold: await lifecycle.hold(), activeTurns: options.activeTurns(), lastRequest });
  }

  async function fail(pending: PendingRestart): Promise<void> {
    if (!lifecycle.restarting()) return;
    lastRequest = { id: pending.id, result: "failed" };
    appendAdminAction(dataDir, { category: "config", action: "restart.server-failed", target: { kind: "server" }, actor: pending.actor });
    await flushAdminActivity(dataDir).catch(() => {});
    forgetPending(dataDir);
    lifecycle.setRestarting(false);
  }

  async function restartNow(pending: PendingRestart): Promise<void> {
    if (!pending.interrupt && options.activeTurns() > 0) return fail(pending);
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
    if ((current.activeTurns ?? 0) > 0 && body.interrupt !== true) {
      return { status: 409, body: { error: "A bot is still working. A restart stops its current step.", code: "working", status: current } };
    }
    const pending: PendingRestart = { id: body.id ?? randomUUID(), at: now(), startedAt, actor, ...(body.interrupt ? { interrupt: true } : {}) };
    try {
      writeFileSync(join(dataDir, REQUEST_FILE), JSON.stringify(pending), { mode: 0o600 });
    } catch {
      return { status: 500, body: { error: "The restart could not be asked for: this server can't write to its data folder.", code: "unwritable", status: current } };
    }
    lifecycle.setRestarting(true);
    appendAdminAction(dataDir, { category: "config", action: "restart.server", target: { kind: "server" }, actor });
    setTimeout(() => void restartNow(pending), options.delayMs ?? 300);
    return { status: 202, body: { status: await status(), request: pending.id } };
  }

  return {
    status,
    request: (actor, body = {}) => lifecycle.exclusive(() => request(actor, body)),
  };
}

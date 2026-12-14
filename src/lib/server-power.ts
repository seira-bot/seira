import { useCallback, useEffect, useMemo, useState } from "react";

import type { ServerRestartStatus } from "../../shared/server-restart";
import { ApiError, api } from "@/state/api";
import { useStore } from "@/state/store";
import { unlessRefused } from "./admin-scope";
import { productName } from "./brand";
import { t } from "./i18n";
import { useOtherServerName } from "./other-server";
import { PowerProblem, rememberWake, type PowerDeps, type PowerRunOptions, type PowerUpdate, type WakeMarker } from "./power";
import { randomUuid } from "./random-uuid";
import { SERVER_UPDATE_DEADLINE_MS, serverUpdateBackup, serverUpdateView, type ServerUpdateStatus } from "./server-update";

const RESTART = "/api/server/restart";
const UPDATE = "/api/updates/server";
const RESTART_POLL_MS = 2_000;
const RESTART_DEADLINE_MS = 120_000;
const UPDATE_POLL_MS = 4_000;
/** Answers that show another request than this one, before the app stops waiting for its own. */
const UPDATE_LOST_POLLS = 3;

export interface ServerPowerIo {
  api: typeof api;
  sleep: (ms: number) => Promise<unknown>;
  now: () => number;
  /** A new name for one request, which the server repeats in the outcome it reports. */
  id: () => string;
  reload: () => void;
  remember: (marker: WakeMarker) => void;
  openUpdates: () => void;
}

const realIo = (openUpdates: () => void = () => {}): ServerPowerIo => ({
  api,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
  id: randomUuid,
  reload: () => window.location.reload(),
  remember: rememberWake,
  openUpdates,
});

const running = (status: ServerUpdateStatus | undefined) => status?.run?.outcome === "requested" || status?.run?.outcome === "running";
const startTime = (status: ServerRestartStatus | null | undefined) => (typeof status?.startedAt === "number" ? status.startedAt : null);
const requestBody = (id: string, options: PowerRunOptions) => JSON.stringify(options.interrupt ? { id, interrupt: true } : { id });

/** What to tell the person when a move, an update or a restart holds the server, or null for another refusal. */
export function lifecycleRefusal(code: unknown): string | null {
  if (code === "moving" || code === "updating" || code === "restarting" || code === "running") return t("power.server.busy");
  if (code === "unknown") return t("power.server.unknown");
  if (code === "uncertain") return t("serverUpdate.uncertain");
  return null;
}

const refusalCode = (error: ApiError) => (error.body as { code?: unknown } | undefined)?.code;

export async function restartServer(io: ServerPowerIo = realIo(), options: PowerRunOptions = {}): Promise<void> {
  const id = io.id();
  const before = startTime(await io.api<ServerRestartStatus>(RESTART, { timeoutMs: 20_000 }).catch(() => null));
  if (before === null) throw new PowerProblem(t("power.server.failed"));
  try {
    await io.api(RESTART, { method: "POST", body: requestBody(id, options), timeoutMs: 20_000 });
  } catch (error) {
    if (error instanceof ApiError) {
      const code = refusalCode(error);
      if (code === "working") throw new PowerProblem(t("power.server.working"), [], t("power.restartNow"));
      if (code === "too-soon") throw new PowerProblem(t("power.server.tooSoon"));
      throw new PowerProblem(lifecycleRefusal(code) ?? t("power.server.failed"));
    }
  }
  const started = io.now();
  while (io.now() - started < RESTART_DEADLINE_MS) {
    await io.sleep(RESTART_POLL_MS);
    const status = await io.api<ServerRestartStatus>(RESTART, { timeoutMs: 5_000 }).catch(() => null);
    const startedAt = startTime(status);
    if (startedAt === null) continue;
    const outcome = status?.lastRequest?.id === id ? status.lastRequest.result : null;
    if (outcome === "failed") throw new PowerProblem(t("power.server.failed"));
    if (outcome === "restarted" && startedAt !== before) {
      io.remember({ kind: "restart", place: "server", startedAt, at: io.now() });
      io.reload();
      return;
    }
    if (startedAt !== before) throw new PowerProblem(t("power.server.unconfirmed"));
    if (status?.wait !== "restarting") throw new PowerProblem(t("power.server.failed"));
  }
  throw new PowerProblem(t("power.server.notBack"));
}

export async function updateServer(io: ServerPowerIo = realIo(), options: PowerRunOptions = {}): Promise<void> {
  const details = [{ label: t("power.details"), run: io.openUpdates }];
  const id = io.id();
  let accepted = false;
  try {
    await io.api(UPDATE, { method: "POST", body: requestBody(id, options), timeoutMs: 20_000 });
    accepted = true;
  } catch (error) {
    if (error instanceof ApiError) {
      const code = refusalCode(error);
      if (code === "working") throw new PowerProblem(t("power.server.working"), [], t("power.updateNow"));
      if (error.status === 429) throw new PowerProblem(t("serverUpdate.reason.tooSoon"));
      throw new PowerProblem(lifecycleRefusal(code) ?? t("serverUpdate.failed"));
    }
  }
  const started = io.now();
  let lost = 0;
  while (io.now() - started < SERVER_UPDATE_DEADLINE_MS) {
    await io.sleep(UPDATE_POLL_MS);
    const status = await io.api<ServerUpdateStatus>(UPDATE, { timeoutMs: 5_000 }).catch(() => null);
    if (!status) continue;
    const run = status.run;
    if (run?.id !== id) {
      if (++lost >= UPDATE_LOST_POLLS) throw new PowerProblem(accepted ? t("power.server.unconfirmed") : t("serverUpdate.failed"), details);
      continue;
    }
    if (running(status)) continue;
    if (run.outcome === "uncertain") throw new PowerProblem(t("serverUpdate.uncertain"), details);
    if (run.outcome === "updated") {
      if (typeof status.current !== "string" || status.current === run.from) continue;
      io.remember({ kind: "update", place: "server", version: status.current, at: io.now() });
      io.reload();
      return;
    }
    const actions = serverUpdateBackup(status) ? [{ label: t("serverUpdate.space.review"), run: io.openUpdates }] : details;
    throw new PowerProblem(serverUpdateView({ check: null, status }).note ?? t("serverUpdate.notChanged"), actions);
  }
  throw new PowerProblem(t("serverUpdate.notBack"), details);
}

export interface ServerPower {
  update: PowerUpdate | null;
  updateHolds: boolean;
  name: string;
  deps: PowerDeps;
  openUpdates(): void;
  refresh(): void;
}

/** The Power button's server actions for this page, or null when this page's session may not restart the server. */
export function useServerPower(): ServerPower | null {
  const { dispatch } = useStore();
  const otherName = useOtherServerName();
  const [offered, setOffered] = useState(false);
  const [update, setUpdate] = useState<ServerUpdateStatus | null>(null);

  const refresh = useCallback(() => {
    void unlessRefused(RESTART, () => api<ServerRestartStatus>(RESTART, { timeoutMs: 20_000 }), null)
      .then((status) => {
        setOffered(Boolean(status?.offered));
        if (!status?.offered) return;
        void unlessRefused(UPDATE, () => api<ServerUpdateStatus>(UPDATE, { timeoutMs: 20_000 }), null)
          .then(setUpdate, () => setUpdate(null));
      }, () => setOffered(false));
  }, []);
  useEffect(refresh, [refresh]);

  const openUpdates = useCallback(() => dispatch({ type: "toggleAppSettings", open: true, section: "overview" }), [dispatch]);
  const deps = useMemo<PowerDeps>(() => {
    const io = realIo(openUpdates);
    return { relaunch: (options) => restartServer(io, options), install: (options) => updateServer(io, options), place: "server" };
  }, [openUpdates]);

  if (!offered) return null;
  const mode = update?.mode;
  const offer = update?.available && update.latest && (mode === "button" || mode === "command") ? { version: update.latest } : null;
  return { update: offer, updateHolds: mode === "button" && !serverUpdateBackup(update), name: otherName ?? productName(), deps, openUpdates, refresh };
}

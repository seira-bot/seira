import { useCallback, useEffect, useMemo, useState } from "react";

import type { ServerRestartStatus } from "../../shared/server-restart";
import { ApiError, api } from "@/state/api";
import { useStore } from "@/state/store";
import { unlessRefused } from "./admin-scope";
import { productName } from "./brand";
import { t } from "./i18n";
import { useOtherServerName } from "./other-server";
import { PowerProblem, rememberWake, type PowerDeps, type PowerRunOptions, type PowerUpdate, type WakeMarker } from "./power";
import { SERVER_UPDATE_DEADLINE_MS, serverUpdateView, type ServerUpdateStatus } from "./server-update";

const RESTART = "/api/server/restart";
const UPDATE = "/api/updates/server";
const RESTART_POLL_MS = 2_000;
const RESTART_DEADLINE_MS = 120_000;
const UPDATE_POLL_MS = 4_000;
/** Answers without a new run, after an unanswered request, before the app says the request did not arrive. */
const UPDATE_LOST_POLLS = 3;

export interface ServerPowerIo {
  api: typeof api;
  sleep: (ms: number) => Promise<unknown>;
  now: () => number;
  reload: () => void;
  remember: (marker: WakeMarker) => void;
  openUpdates: () => void;
}

const realIo = (openUpdates: () => void = () => {}): ServerPowerIo => ({
  api,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
  reload: () => window.location.reload(),
  remember: rememberWake,
  openUpdates,
});

const running = (status: ServerUpdateStatus | undefined) => status?.run?.outcome === "requested" || status?.run?.outcome === "running";
const startTime = (status: ServerRestartStatus | null | undefined) => (typeof status?.startedAt === "number" ? status.startedAt : null);

const restartRefusal = (code: unknown): string => {
  if (code === "too-soon") return t("power.server.tooSoon");
  if (code === "moving" || code === "updating" || code === "restarting") return t("power.server.busy");
  if (code === "unknown") return t("power.server.unknown");
  return t("power.server.failed");
};

export async function restartServer(io: ServerPowerIo = realIo(), options: PowerRunOptions = {}): Promise<void> {
  const before = startTime(await io.api<ServerRestartStatus>(RESTART, { timeoutMs: 20_000 }).catch(() => null));
  if (before === null) throw new PowerProblem(t("power.server.failed"));
  try {
    await io.api(RESTART, { method: "POST", body: JSON.stringify(options.interrupt ? { interrupt: true } : {}), timeoutMs: 20_000 });
  } catch (error) {
    if (error instanceof ApiError) {
      const code = (error.body as { code?: unknown } | undefined)?.code;
      if (code === "working") throw new PowerProblem(t("power.server.working"), [], t("power.restartNow"));
      throw new PowerProblem(restartRefusal(code));
    }
  }
  const started = io.now();
  while (io.now() - started < RESTART_DEADLINE_MS) {
    await io.sleep(RESTART_POLL_MS);
    const now = await io.api<ServerRestartStatus>(RESTART, { timeoutMs: 5_000 }).catch(() => null);
    const startedAt = startTime(now);
    if (startedAt === null) continue;
    if (startedAt !== before) {
      io.remember({ kind: "restart", place: "server", startedAt, at: io.now() });
      io.reload();
      return;
    }
    if (now?.wait !== "restarting") throw new PowerProblem(t("power.server.failed"));
  }
  throw new PowerProblem(t("power.server.notBack"));
}

export async function updateServer(io: ServerPowerIo = realIo(), options: PowerRunOptions = {}): Promise<void> {
  const details = [{ label: t("power.details"), run: io.openUpdates }];
  const before = await io.api<ServerUpdateStatus>(UPDATE, { timeoutMs: 20_000 }).catch(() => null);
  if (!before) throw new PowerProblem(t("serverUpdate.failed"));
  if (!options.interrupt && before.activeTurns > 0) throw new PowerProblem(t("power.server.working"), [], t("power.updateNow"));
  let mine: number | undefined;
  try {
    mine = (await io.api<{ status?: ServerUpdateStatus }>(UPDATE, { method: "POST", body: "{}", timeoutMs: 20_000 })).status?.run?.at;
  } catch (error) {
    if (error instanceof ApiError) {
      const status = (error.body as { status?: ServerUpdateStatus } | undefined)?.status;
      if (error.status === 429) throw new PowerProblem(t("serverUpdate.reason.tooSoon"));
      if (!(error.status === 409 && running(status))) throw new PowerProblem(t("serverUpdate.failed"));
      mine = status?.run?.at;
    }
  }
  const started = io.now();
  let lost = 0;
  while (io.now() - started < SERVER_UPDATE_DEADLINE_MS) {
    await io.sleep(UPDATE_POLL_MS);
    const status = await io.api<ServerUpdateStatus>(UPDATE, { timeoutMs: 5_000 }).catch(() => null);
    const run = status?.run;
    if (!status || !run || typeof run.at !== "number") continue;
    if (mine === undefined) {
      if (run.at === before.run?.at) {
        if (++lost >= UPDATE_LOST_POLLS) throw new PowerProblem(t("serverUpdate.failed"));
        continue;
      }
      mine = run.at;
    }
    if (run.at !== mine || running(status)) continue;
    if (run.outcome === "updated") {
      if (typeof status.current !== "string" || status.current === run.from) continue;
      io.remember({ kind: "update", place: "server", version: status.current, at: io.now() });
      io.reload();
      return;
    }
    throw new PowerProblem(serverUpdateView({ check: null, status }).note ?? t("serverUpdate.notChanged"), details);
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
  return { update: offer, updateHolds: mode === "button", name: otherName ?? productName(), deps, openUpdates, refresh };
}

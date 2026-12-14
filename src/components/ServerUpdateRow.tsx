import { useCallback, useEffect, useState } from "react";

import { DESKTOP_DOWNLOAD_URL } from "../../shared/computer-ask";
import { unlessRefused } from "@/lib/admin-scope";
import { openExternalLink } from "@/lib/app-links";
import { t } from "@/lib/i18n";
import { lifecycleRefusal } from "@/lib/server-power";
import { serverUpdateConfirmBody, serverUpdateView, type ServerUpdateBackup, type ServerUpdateCheck, type ServerUpdateStatus, type ServerUpdateView } from "@/lib/server-update";
import { ApiError } from "@/state/api";
import { api, useStore } from "@/state/store";
import type { AppUpdateAnswer, AppUpdateWay } from "@/types/ogb";
import { ConfirmDialog } from "./ConfirmDialog";
import { RefreshCw } from "lucide-react";

const STATUS = "/api/updates/server";
const POLL_MS = 4_000;

/** This desktop app's version when the window shows a server from the Server menu that may ask for the app's update. */
function askableAppVersion(): string | null {
  const ogb = typeof window === "undefined" ? undefined : window.ogb;
  return ogb?.app?.ownPage === false && ogb.appUpdate && ogb.app.version ? ogb.app.version : null;
}

const settled = (status: ServerUpdateStatus | null) => status?.run?.outcome !== "requested" && status?.run?.outcome !== "running";

/** The check every session may read, the admin's button state, and the press. While the server restarts the page's
 * connection drops; the store's own reconnect brings it back (`state.connected`), and only then is the server asked again. */
export function useServerUpdate() {
  const { state } = useStore();
  const connected = state.connected !== false;
  const [check, setCheck] = useState<ServerUpdateCheck | null>(null);
  const [status, setStatus] = useState<ServerUpdateStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState(false);
  const [pressed, setPressed] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [appAnswer, setAppAnswer] = useState<AppUpdateAnswer | null>(null);
  const [appWay, setAppWay] = useState<AppUpdateWay | null>(null);
  const askable = askableAppVersion() !== null;
  useEffect(() => {
    if (!askable) return;
    let alive = true;
    void Promise.resolve(window.ogb?.appUpdate?.way?.()).then((way) => { if (alive && way) setAppWay(way); }, () => {});
    return () => { alive = false; };
  }, [askable]);

  const readStatus = useCallback(async () => {
    const next = await unlessRefused(STATUS, () => api<ServerUpdateStatus>(STATUS, { timeoutMs: 20_000 }), null);
    setStatus(next);
    return next;
  }, []);

  const load = useCallback(async () => {
    setChecking(true);
    setFailed(false);
    try {
      const next = await api<ServerUpdateCheck>("/api/updates/check", { timeoutMs: 20_000 });
      setCheck(next);
      if (next.install !== "desktop" && next.install !== "managed") await readStatus().catch(() => null);
    } catch {
      setFailed(true);
    } finally {
      setChecking(false);
    }
  }, [readStatus]);

  useEffect(() => {
    void load();
  }, [load]);

  const updating = pressed || !settled(status);
  const [waitingSince, setWaitingSince] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!updating) return void setWaitingSince(null);
    setWaitingSince((since) => since ?? Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [updating]);
  useEffect(() => {
    if (!updating || pressed || !connected) return;
    let alive = true;
    const ask = () => void readStatus().then((next) => {
      if (alive && settled(next)) void load();
    }).catch(() => {});
    ask();
    const timer = setInterval(ask, POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [updating, pressed, connected, readStatus, load]);

  /** `interrupt`: the person saw that bots are working and still chose to update. Answers "working" when a bot started
   * since, so the person is asked again. */
  const updateServer = useCallback(async (interrupt: boolean, cleanup?: string): Promise<"working" | undefined> => {
    setPressed(true);
    setProblem(null);
    try {
      const body = { ...(interrupt ? { interrupt: true } : {}), ...(cleanup ? { cleanup } : {}) };
      const answer = await api<{ status: ServerUpdateStatus }>(STATUS, { method: "POST", body: JSON.stringify(body), timeoutMs: 20_000 });
      setStatus(answer.status);
    } catch (error) {
      if (error instanceof ApiError) {
        const body = error.body as { status?: ServerUpdateStatus; code?: string } | undefined;
        if (error.status === 403) setStatus(null);
        else if (body?.status) setStatus(body.status);
        if (error.status === 409 && body?.code === "working") return "working";
        if (error.status === 409 && body?.code === "backup-changed") {
          await readStatus().catch(() => setStatus(null));
          setProblem(t("serverUpdate.space.changed"));
          return;
        }
        setProblem(error.status === 429 ? t("serverUpdate.reason.tooSoon") : error.status === 409 ? (body?.code === "running" ? null : lifecycleRefusal(body?.code)) : t("serverUpdate.failed"));
      } else {
        // No answer: the server may already be stopping for the update. Wait for it as if it had said so.
        setStatus((current) => current && { ...current, run: { outcome: "requested", from: current.current, at: Date.now() } });
      }
    } finally {
      setPressed(false);
    }
  }, [readStatus]);

  /** The admin checked the server and closes an update whose outcome stayed uncertain. */
  const resolveUpdate = useCallback(async () => {
    setProblem(null);
    try {
      const answer = await api<{ status: ServerUpdateStatus }>(STATUS, { method: "POST", body: JSON.stringify({ resolve: true }), timeoutMs: 20_000 });
      setStatus(answer.status);
    } catch (error) {
      if (error instanceof ApiError) {
        const body = error.body as { status?: ServerUpdateStatus } | undefined;
        if (body?.status) setStatus(body.status);
      }
      setProblem(t("serverUpdate.resolveFailed"));
    }
  }, []);

  const updateApp = useCallback(async () => {
    try {
      setAppAnswer(await window.ogb!.appUpdate!.request());
    } catch {
      setAppAnswer("failed");
    }
  }, []);

  const waitedMs = waitingSince === null ? 0 : Math.max(0, now - waitingSince);
  const view: ServerUpdateView = serverUpdateView({ check, status, app: askableAppVersion(), checking, failed, pressed, appAnswer, appWay, waitedMs });
  const note = problem && view.backup ? [problem, view.note].filter(Boolean).join(" ") : problem;
  return { check, status, view: note ? { ...view, note, noteTone: "danger" as const } : view, load, readStatus, updateServer, updateApp, resolveUpdate };
}

const ACTION_LABEL = {
  check: "settings.updates.check",
  "update-server": "serverUpdate.updateServer",
  "update-app": "serverUpdate.updateApp",
  "download-app": "serverUpdate.downloadApp",
  reload: "settings.simple.updates.reload",
  "resolve-update": "serverUpdate.resolve",
} as const;

export function ServerUpdateRow({ title }: { title: string }) {
  const update = useServerUpdate();
  const [confirming, setConfirming] = useState<"update" | ServerUpdateBackup | null>(null);
  const { view, check, status } = update;
  const backup = confirming && confirming !== "update" ? confirming : undefined;
  const storageWarning = view.noteTone === "danger" && (status?.run?.reason === "no-room" || status?.run?.storageError);
  const changed = backup !== undefined && backup.token !== view.backup?.token;
  const press = () => {
    if (view.action === "check") return void update.load();
    if (view.action === "reload") return window.location.reload();
    if (view.action === "resolve-update") return void update.resolveUpdate();
    if (view.action === "update-app") return void update.updateApp();
    if (view.action === "download-app") return void openExternalLink(DESKTOP_DOWNLOAD_URL);
    if (view.action === "update-server") {
      void update.readStatus().catch(() => null);
      setConfirming("update");
    }
  };
  const release = check?.available && check.releaseUrl && view.action !== "check" ? check.releaseUrl : null;
  const exactVersion = check && `v${check.current}`;
  const detail = [view.label, view.subtitle].filter((part) => part && part !== exactVersion).join(" ");
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span data-server-version="">{title}</span>
        {release && (
          <button type="button" className="ui-button ui-button-md max-w-full rounded-full whitespace-normal" onClick={() => openExternalLink(release)}>{t("settings.simple.updates.seeRelease")}</button>
        )}
        {view.action && (
          <button type="button" className="ui-button ui-button-md max-w-full rounded-full whitespace-normal" disabled={view.busy} onClick={press}>
            {view.action === "check" && <RefreshCw size={14} aria-hidden="true" />}
            {t(ACTION_LABEL[view.action])}
          </button>
        )}
      </div>
      <div role="status" aria-live="polite" className="mt-2 flex flex-col gap-1 empty:hidden">
        {check && detail && <p>{detail}</p>}
        {!check && (view.busy || view.label !== t("sidebar.update.check")) && <p>{view.label}</p>}
        {view.note && (
          <p className={storageWarning ? "rounded-lg border border-danger/40 bg-card px-3 py-2 text-ink" : view.noteTone === "danger" ? "text-danger" : undefined}>
            {view.note}
          </p>
        )}
      </div>
      {view.backup && (
        <button type="button" className="ui-button ui-button-md mt-2 !h-auto max-w-full self-start rounded-full whitespace-normal !text-danger"
          onClick={() => setConfirming(view.backup ?? null)}>
          {t("serverUpdate.space.delete")}
        </button>
      )}
      <ConfirmDialog
        open={confirming !== null}
        title={t(backup ? "serverUpdate.space.confirmTitle" : "serverUpdate.confirmTitle")}
        body={changed ? t("serverUpdate.space.changed") : serverUpdateConfirmBody(status?.activeTurns ?? 0, backup)}
        confirmLabel={t(backup ? "serverUpdate.space.confirm" : "serverUpdate.updateServer")}
        confirmDisabled={changed}
        tone="danger"
        onCancel={() => setConfirming(null)}
        onConfirm={() => {
          if (changed || !confirming) return;
          setConfirming(null);
          void update.updateServer((status?.activeTurns ?? 0) > 0, backup?.token).then((answer) => {
            if (answer === "working") setConfirming(confirming);
          });
        }}
      />
    </>
  );
}

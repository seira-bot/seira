import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { WorkspaceMoveInStatus } from "../../shared/workspace-backup";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { backupSizeText } from "@/lib/workspace-backup-sizes";
import { readMoveCode } from "@/lib/workspace-move-code";
import { api } from "@/state/store";
import { SETTINGS_INPUT, SettingsField } from "./SettingsPrimitives";
import { SettingsDialog } from "./settings/SettingsDialog";

const BASE = "/api/workspace-backup/move-in";
const POLL_MS = 1_000;

const statusOf = (cause: unknown) => cause instanceof Error && "status" in cause ? cause.status : undefined;
const messageOf = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

/** The old server's side: the code to paste on the new server. */
export function MoveCodeDialog({ code, onClose }: { code: string; onClose: () => void }) {
  const { state, copy } = useCopyFeedback(code);
  return <SettingsDialog title={t("backup.moveOut.title")} onClose={onClose}>
    <p className="text-[13px] leading-[18px] text-ink-secondary">{t("backup.moveOut.next")}</p>
    <SettingsField label={t("backup.moveIn.code")} hint={t("backup.moveOut.keep")}>
      <input data-move-code="" readOnly value={code} onFocus={(event) => event.target.select()} className={SETTINGS_INPUT} />
    </SettingsField>
    <div className="flex items-center justify-end gap-2">
      <button type="button" className="ui-button" onClick={onClose}>{t("common.close")}</button>
      <button type="button" className="ui-button ui-button-primary" data-move-code-copy="" onClick={copy}>
        <span aria-live="polite">{state === "copied" ? t("backup.moveOut.copied") : state === "failed" ? t("common.copyFailed") : t("common.copy")}</span>
      </button>
    </div>
  </SettingsDialog>;
}

/** Deletes a pull and its file on this server. One that is gone already counts as deleted. */
export async function removeMovedBackup(id: string): Promise<void> {
  try { await api(`${BASE}/${id}`, { method: "DELETE" }); }
  catch (cause) { if (statusOf(cause) !== 404) throw cause; }
}

/** Follows one pull. `onReady` gets the id that validation takes. */
export function useWorkspaceMoveIn(onReady: (id: string) => void) {
  const [id, setId] = useState<string | null>(null);
  const [progress, setProgress] = useState<WorkspaceMoveInStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ready = useRef(onReady);
  ready.current = onReady;
  const stopping = useRef(false);

  const follow = (next: string) => { setProgress(null); setError(null); setId(next); };
  const end = (reason: string | null) => { setId(null); setProgress(null); setError(reason); };

  useEffect(() => {
    if (!id) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const status: WorkspaceMoveInStatus = await api(`${BASE}/${id}`);
        if (!alive) return;
        if (stopping.current) { timer = setTimeout(() => void poll(), POLL_MS); return; }
        if (status.state === "ready") { end(null); ready.current(id); return; }
        if (status.state === "failed") {
          end(status.error ?? t("backup.moveIn.gone"));
          // The reason is on screen now, so the server need not name this pull again.
          void api(`${BASE}/${id}`, { method: "DELETE" }).catch(() => {});
          return;
        }
        setProgress(status);
      } catch (cause) {
        if (!alive) return;
        const status = stopping.current ? undefined : statusOf(cause);
        if (status === 404) { end(t("backup.moveIn.gone")); return; }
        if (status === 401 || status === 403) { end(messageOf(cause)); return; }
      }
      timer = setTimeout(() => void poll(), POLL_MS);
    };
    void poll();
    return () => { alive = false; clearTimeout(timer); };
  }, [id]);

  /** False when the server refused; the reason is in `error`, so it shows even after the dialog closed. */
  const start = async (body: { address: string; id: string; token: string; sha256: string }): Promise<boolean> => {
    setError(null);
    try {
      const started: { id: string } = await api(BASE, { method: "POST", body: JSON.stringify(body) });
      follow(started.id);
      return true;
    } catch (cause) { setError(messageOf(cause)); return false; }
  };
  const stop = async () => {
    if (!id) return;
    stopping.current = true;
    try { await removeMovedBackup(id); end(null); }
    finally { stopping.current = false; }
  };
  return { running: id !== null, progress, error, clearError: () => setError(null), follow, start, stop };
}

export type WorkspaceMoveIn = ReturnType<typeof useWorkspaceMoveIn>;

const percentOf = ({ received, total }: { received: number; total: number }) => Math.floor((received / total) * 100);

/** One line for where the pull is. Every byte is here before the server compares the checksum. */
export function moveInLine(progress: WorkspaceMoveInStatus | null): string {
  if (!progress || !progress.total) return t("backup.moveIn.connecting");
  if (progress.received >= progress.total) return t("backup.moveIn.checking");
  return t("backup.moveIn.downloading", { received: backupSizeText(progress.received), total: backupSizeText(progress.total), percent: percentOf({ received: progress.received, total: progress.total }) });
}

/** The new server's side: the code and the address of the old server, then the progress. Closing it stops nothing. */
export function MoveInDialog({ move, onClose }: { move: WorkspaceMoveIn; onClose: () => void }) {
  const [code, setCode] = useState("");
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const clearErrors = () => { setProblem(null); move.clearError(); };
  const enterCode = (text: string) => {
    setCode(text);
    clearErrors();
    const read = readMoveCode(text);
    if (read) setAddress(read.address);
  };
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try { await work(); }
    catch (cause) { if (alive.current) setProblem(messageOf(cause)); }
    finally { if (alive.current) setBusy(false); }
  };
  const submit = () => run(async () => {
    const read = readMoveCode(code);
    if (!read) throw new Error(t("backup.moveIn.badCode"));
    const started = await move.start({ ...read, address: address.trim() });
    if (started && alive.current) { setCode(""); setAddress(""); }
  });

  const error = problem ?? move.error;
  const alert = error && <p role="alert" className="break-words text-[12px] leading-4 text-danger">{error}</p>;
  const { progress } = move;
  if (move.running) return <SettingsDialog title={t("backup.moveIn.title")} onClose={onClose}>
    <div className="flex flex-col gap-3">
      <p role="status" className="flex items-center gap-2 text-[13px] leading-[18px] tabular-nums text-ink"><Loader2 aria-hidden="true" size={14} className="shrink-0 animate-spin" />{moveInLine(progress)}</p>
      {progress && progress.total ? <div role="progressbar" aria-label={t("backup.moveIn.title")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentOf({ received: progress.received, total: progress.total })} className="h-1 w-full overflow-hidden rounded-full bg-ink/[0.08]">
        <div className="h-full rounded-full bg-accent" style={{ width: `${percentOf({ received: progress.received, total: progress.total })}%` }} />
      </div> : null}
      <p className="text-[12px] leading-4 text-ink-secondary">{t("backup.moveIn.keepsGoing")}</p>
    </div>
    {alert}
    <div className="flex items-center justify-end gap-2">
      <button type="button" className="ui-button" data-move-in-stop="" disabled={busy} onClick={() => void run(move.stop)}>{t("backup.moveIn.stop")}</button>
      <button type="button" className="ui-button" onClick={onClose}>{t("common.close")}</button>
    </div>
  </SettingsDialog>;
  return <SettingsDialog title={t("backup.moveIn.title")} onClose={onClose}>
    <form data-move-in-form="" className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <p className="text-[13px] leading-[18px] text-ink-secondary">{t("backup.moveIn.hint")}</p>
      <SettingsField label={t("backup.moveIn.code")}>
        <input data-move-in-code="" autoComplete="off" spellCheck={false} required disabled={busy} value={code} onChange={(event) => enterCode(event.target.value)} className={SETTINGS_INPUT} />
      </SettingsField>
      <SettingsField label={t("backup.moveIn.address")} hint={t("backup.moveIn.addressHint")}>
        <input data-move-in-address="" autoComplete="off" spellCheck={false} required disabled={busy} value={address} placeholder="https://" onChange={(event) => { setAddress(event.target.value); clearErrors(); }} className={SETTINGS_INPUT} />
      </SettingsField>
      {alert}
      <div className="flex items-center justify-end gap-2">
        <button type="button" className="ui-button" onClick={onClose}>{t("common.cancel")}</button>
        <button type="submit" className="ui-button ui-button-primary gap-1.5" disabled={busy || !code.trim() || !address.trim()}>
          {busy && <Loader2 aria-hidden="true" size={14} className="animate-spin" />}{t("backup.moveIn.start")}
        </button>
      </div>
    </form>
  </SettingsDialog>;
}

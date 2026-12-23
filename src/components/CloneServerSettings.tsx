import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { ClonePasskey, CloneSourceView, CloneStatus } from "../../shared/clone";
import type { WorkspaceNeedsActionKind } from "../../shared/workspace-backup";
import { t } from "@/lib/i18n";
import { signInWithPasskey } from "@/lib/passkeys";
import { backupSizeText, readBackupSizes } from "@/lib/workspace-backup-sizes";
import type { LocaleKey } from "@/locales";
import { ApiError } from "@/state/api";
import { api } from "@/state/store";
import { ConfirmDialog } from "./ConfirmDialog";
import { Layer } from "./Layer";
import { LearnMore, SETTINGS_INPUT, SettingRow, SettingsEmptyRow, SettingsField, SettingsGroup, SettingsRows, StatusDot } from "./SettingsPrimitives";
import { SettingsDialog } from "./settings/SettingsDialog";

const PATH = "/api/clone";
export const CLONE_GUIDE_URL = "https://github.com/seira-bot/seira/blob/main/docs/self-hosting.md#clone-to-another-server";
const FAST_MS = 2_000;
const SLOW_MS = 10_000;
/** This server asks the new one first, for up to 20 seconds. */
const ANSWER_MS = 40_000;
/** Both servers first let their work end, and the new one can take two minutes to stop. */
const STEP_MS = 4 * 60_000;
/** The question opens under the pointer, so a double click must not answer it. */
const ARM_MS = 600;

const STEPS: Record<NonNullable<CloneSourceView["copy"]>["step"], LocaleKey> = {
  export: "cloneServer.step.export", send: "cloneServer.step.send", install: "cloneServer.step.install", start: "cloneServer.step.start",
};
const NEEDS: Record<WorkspaceNeedsActionKind, LocaleKey> = {
  "routines-on": "cloneServer.needs.routines", "webhooks-on": "cloneServer.needs.webhooks", "app-automations-on": "cloneServer.needs.appAutomations",
};

type Seen = CloneStatus | "refused" | "missing" | "unread";
type Stage = "none" | "reserved" | "copying" | "stopped" | "done" | "undoing";
function stageOf(clone: CloneSourceView | null): Stage {
  if (!clone || clone.state === "cancelled" || clone.state === "resumed") return "none";
  if (clone.state === "reserved") return "reserved";
  if (clone.state === "resuming" || clone.undoing) return "undoing";
  return clone.committed ? "done" : clone.problem ? "stopped" : "copying";
}
const statusIn = (seen: Seen | null): CloneStatus | null => (seen !== null && typeof seen === "object" ? seen : null);
/** The server's own words, or null when no answer came. */
const messageOf = (cause: unknown) => (cause instanceof ApiError && typeof cause.body?.error === "string" ? cause.message : null);

/** Moves everything on this server to another one, which then works in its place (docs/self-hosting.md). For an admin in
 * a browser; `quiet` shows it only while a clone is under way. */
export function CloneServerSettings({ sought = false, quiet = false }: { sought?: boolean; quiet?: boolean }) {
  const [seen, setSeen] = useState<Seen | null>(null);
  /** The last question got no answer, and what is shown is from before. */
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  /** Why the last step failed, and where the clone was then: it says nothing about a later stage. */
  const [failed, setFailed] = useState<{ why: string; at: Stage } | null>(null);
  const [form, setForm] = useState(false);
  const [asking, setAsking] = useState<"start" | "undo" | null>(null);
  const [armed, setArmed] = useState(false);
  /** Counts what this page asked for. An answer to an older question is not shown. */
  const asked = useRef(0);
  const alive = useRef(true);
  const control = useRef<HTMLButtonElement>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    setArmed(false);
    if (!asking) return;
    const timer = window.setTimeout(() => setArmed(true), ARM_MS);
    return () => window.clearTimeout(timer);
  }, [asking]);

  const read = async (background = false): Promise<Seen | null> => {
    const mine = ++asked.current;
    let next: Seen;
    try { next = await api(PATH, { timeoutMs: ANSWER_MS, background }) as CloneStatus; } catch (cause) {
      const code = cause instanceof ApiError ? cause.status : 0;
      next = code === 401 || code === 403 ? "refused" : code === 404 ? "missing" : "unread";
    }
    if (!alive.current || mine !== asked.current) return null;
    setStale(next === "unread");
    setSeen((before) => (next === "unread" && statusIn(before) ? before : next));
    return next;
  };
  useEffect(() => { void read(); }, []);

  const status = statusIn(seen), clone = status?.clone ?? null, stage = stageOf(clone);
  const error = failed?.at === stage ? failed.why : null;
  const every = busy || stage === "none" ? 0 : stage === "copying" || stage === "undoing" ? FAST_MS : SLOW_MS;
  useEffect(() => {
    if (!every) return;
    let timer: number | undefined, live = true;
    const next = () => { timer = window.setTimeout(() => void read(true).finally(() => { if (live) next(); }), every); };
    next();
    return () => { live = false; window.clearTimeout(timer); };
  }, [every]);

  const act = async (work: () => Promise<string | null>): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setFailed(null);
    asked.current += 1;
    let said: string | null, lost = false;
    try { said = await work(); } catch (cause) { said = messageOf(cause); lost = said === null; }
    // An answer can be lost after the step was done, so what holds is read again.
    const now = statusIn(await read());
    if (!alive.current) return false;
    const at = now ? stageOf(now.clone) : stage;
    if (lost && at === stage) said = t("cloneServer.noAnswer");
    setFailed(said === null ? null : { why: said, at });
    setBusy(false);
    setAsking(null);
    return said === null;
  };
  const step = (name: string, body: Record<string, unknown>) => api(`${PATH}/${name}`, { method: "POST", body: JSON.stringify(body), timeoutMs: STEP_MS });

  /** Null when this sign-in may stop this server and start it again; otherwise why not. */
  const withPasskey = async (): Promise<string | null> => {
    if (status?.passkey === "ready") return null;
    const signed = await signInWithPasskey();
    if (!signed.ok) return signed.cancelled ? t("cloneServer.passkey.cancelled") : signed.error;
    const { passkey } = await api(PATH, { timeoutMs: ANSWER_MS }) as { passkey: ClonePasskey };
    return passkey === "ready" ? null : t(passkey === "new" ? "cloneServer.passkey.new" : "cloneServer.passkey.again");
  };
  const start = (operation: string, leaveOut = false) => act(async () => {
    const said = await withPasskey();
    if (!said) await step("confirm", { operation, leaveOut });
    return said;
  });
  const undo = (operation: string, stopped: boolean) => act(async () => {
    const said = stopped ? await withPasskey() : null;
    if (said) return said;
    const { clone: after } = await step("undo", { operation }) as { clone: CloneSourceView };
    // Only this answer says why the new server hasn't stopped yet.
    return stageOf(after) === "undoing" ? after.problem ?? null : null;
  });

  if (seen === null) return null;
  if (!sought && (quiet ? stage === "none" : seen === "missing")) return null;
  const guide = <LearnMore href={CLONE_GUIDE_URL} />;
  const address = clone?.address ?? "";
  const undoButton = (label: LocaleKey) => (
    <button ref={control} type="button" disabled={busy} onClick={() => { setFailed(null); setAsking("undo"); }} className="ui-button">{t(label)}</button>
  );
  const silent = clone?.target === "unreachable" && <SettingsEmptyRow>{t("cloneServer.unreachable")}</SettingsEmptyRow>;

  const rows = () => {
    if (seen === "unread") {
      return (
        <SettingRow title={t("cloneServer.unread")}>
          <button type="button" disabled={busy} onClick={() => void act(async () => null)} className="ui-button">{t("common.tryAgain")}</button>
        </SettingRow>
      );
    }
    if (seen === "refused") return <SettingsEmptyRow>{t("cloneServer.adminOnly", { address: window.location.origin })}</SettingsEmptyRow>;
    if (seen === "missing") return <SettingsEmptyRow>{t("cloneServer.missing")}</SettingsEmptyRow>;
    if (!clone || stage === "none") {
      return <>
        <SettingRow title={t("cloneServer.row")} subtitle={<>{t("cloneServer.rowLine")}{" "}{guide}</>}>
          <button ref={control} type="button" disabled={busy} onClick={() => { setFailed(null); setForm(true); }} className="ui-button">{t("cloneServer.open")}</button>
        </SettingRow>
        {clone && <SettingsEmptyRow>{t(clone.state === "resumed" ? "cloneServer.undone" : "cloneServer.cancelled", { address })}</SettingsEmptyRow>}
      </>;
    }
    if (stage === "reserved") {
      const waits = clone.target === "staged";
      return <>
        <SettingRow title={t("cloneServer.reserved", { address })}
          subtitle={waits ? <><StatusDot tone="success" />{t("cloneServer.reservedLine")}</> : clone.target === "unreachable" ? t("cloneServer.unreachable") : t("cloneServer.gone")}>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={busy} onClick={() => void undo(clone.operation, false)} className="ui-button">{t("common.cancel")}</button>
            {waits && <button ref={control} type="button" disabled={busy} onClick={() => { setFailed(null); setAsking("start"); }} className="ui-button ui-button-primary">{t("cloneServer.start")}</button>}
          </div>
        </SettingRow>
        {waits && <Summary />}
        {clone.waitsFor.length > 0 && <SettingsEmptyRow>{t("cloneServer.waitsFor", { work: clone.waitsFor.join(", ") })}</SettingsEmptyRow>}
      </>;
    }
    if (stage === "done") {
      return <>
        <SettingRow title={t("cloneServer.done", { address })} subtitle={<><StatusDot tone="success" />{t("cloneServer.doneLine")}</>}>
          {undoButton("cloneServer.undo")}
        </SettingRow>
        {silent}
        <SettingsEmptyRow>
          <div className="flex flex-col gap-1">
            <span>{t("cloneServer.signInThere")}</span>
            {clone.needs.map(({ kind, count }) => <span key={kind}>{t(Object.hasOwn(NEEDS, kind) ? NEEDS[kind] : "cloneServer.needs.other", { count })}</span>)}
          </div>
        </SettingsEmptyRow>
      </>;
    }
    if (stage === "undoing") {
      return (
        <SettingRow title={t("cloneServer.undoing")} subtitle={<span className="break-words">{clone.problem ?? t("cloneServer.undoingLine", { address })}</span>}>
          <button ref={control} type="button" disabled={busy} onClick={() => void undo(clone.operation, true)} className="ui-button">{t("cloneServer.finishUndo")}</button>
        </SettingRow>
      );
    }
    if (stage === "stopped") {
      return <>
        <SettingRow title={t("cloneServer.stopped")} subtitle={t("cloneServer.stoppedLine")}>
          <div className="flex flex-wrap items-center gap-2">
            {undoButton("cloneServer.undo")}
            <button type="button" disabled={busy} onClick={() => void start(clone.operation)} className="ui-button ui-button-primary">{t("cloneServer.goOn")}</button>
          </div>
        </SettingRow>
        <SettingsEmptyRow><span role="alert" className="min-w-0 whitespace-pre-line break-words text-danger">{clone.problem}</span></SettingsEmptyRow>
        {clone.canLeaveOut && (
          <SettingRow title={t("cloneServer.leaveOut")} subtitle={t("cloneServer.leaveOutLine")}>
            <button type="button" disabled={busy} onClick={() => void start(clone.operation, true)} className="ui-button">{t("cloneServer.leaveOutGoOn")}</button>
          </SettingRow>
        )}
      </>;
    }
    const { copy } = clone;
    return <>
      <SettingRow title={t("cloneServer.copying", { address })} subtitle={t("cloneServer.copyingLine")} message={<Progress copy={copy} />}>
        {undoButton("cloneServer.undo")}
      </SettingRow>
      {silent}
    </>;
  };

  return (
    <SettingsGroup label={t("cloneServer.title")} block="clone" description={t("cloneServer.description")}>
      <SettingsRows>
        {rows()}
        {busy && !form && !asking && <SettingsEmptyRow><span role="status">{t("cloneServer.working")}</span></SettingsEmptyRow>}
        {stale && status && <SettingsEmptyRow><span role="status">{t("cloneServer.stale")}</span></SettingsEmptyRow>}
        {error && !form && <SettingsEmptyRow><span role="alert" className="break-words text-danger">{error}</span></SettingsEmptyRow>}
      </SettingsRows>
      {form && <ReserveDialog busy={busy} error={error} onClose={() => { setForm(false); setFailed(null); }}
        onSend={async (where, code) => { if (await act(async () => { await step("reserve", { address: where, code }); return null; })) setForm(false); }} />}
      {asking && clone && (
        <Layer modal>
          <ConfirmDialog open title={t(asking === "start" ? "cloneServer.askStart" : "cloneServer.askUndo")} pending={busy} confirmDisabled={!armed} returnFocusRef={control}
            body={<>
              <p>{t(asking === "start" ? "cloneServer.askStartLine" : stage === "done" ? "cloneServer.askUndoDone" : "cloneServer.askUndoLine")}</p>
              {status?.passkey !== "ready" && <p className="mt-2">{t("cloneServer.passkey.asks")}</p>}
            </>}
            confirmLabel={t(asking === "start" ? "cloneServer.startNow" : "cloneServer.undoNow")}
            onCancel={() => { if (armed && !busy) setAsking(null); }}
            onConfirm={() => { if (armed) void (asking === "start" ? start(clone.operation) : undo(clone.operation, true)); }} />
        </Layer>
      )}
    </SettingsGroup>
  );
}

/** What a clone brings and what it doesn't, before anything stops. */
function Summary() {
  const [bytes, setBytes] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    api("/api/workspace-backup/sizes", { timeoutMs: ANSWER_MS }).then((answer) => { if (live) setBytes(readBackupSizes(answer)?.total ?? null); }, () => {});
    return () => { live = false; };
  }, []);
  return (
    <SettingsEmptyRow>
      <ul className="flex list-disc flex-col gap-1 pl-4">
        <li>{t("cloneServer.sum.copied")}{bytes !== null && <>{" "}{t("cloneServer.sum.size", { size: backupSizeText(bytes) })}</>}</li>
        <li>{t("cloneServer.sum.signIns")}</li>
        <li>{t("cloneServer.sum.paused")}</li>
        <li>{t("cloneServer.sum.off")}</li>
        <li>{t("cloneServer.sum.newOne")}</li>
      </ul>
    </SettingsEmptyRow>
  );
}

function Progress({ copy }: { copy: CloneSourceView["copy"] }) {
  const step = copy ? t(STEPS[copy.step]) : t("cloneServer.step.waiting");
  const sending = copy?.step === "send" && copy.total ? { ...copy, total: copy.total, percent: Math.floor((copy.sent / copy.total) * 100) } : null;
  return (
    <div className="flex flex-col gap-2">
      <p className="flex items-center gap-2 text-[13px] leading-[18px] tabular-nums text-ink">
        <Loader2 aria-hidden="true" size={14} className="shrink-0 animate-spin motion-reduce:animate-none" />
        {/* The numbers change every two seconds; only a new step is read out. */}
        <span><span role="status">{step}</span>{sending && <>{" "}{t("cloneServer.sent", { sent: backupSizeText(sending.sent), total: backupSizeText(sending.total), percent: sending.percent })}</>}</span>
      </p>
      {sending && (
        <div role="progressbar" aria-label={t("cloneServer.title")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={sending.percent} className="h-1 w-full overflow-hidden rounded-full bg-ink/[0.08]">
          <div className="h-full rounded-full bg-accent" style={{ width: `${sending.percent}%` }} />
        </div>
      )}
    </div>
  );
}

function ReserveDialog({ busy, error, onClose, onSend }: { busy: boolean; error: string | null; onClose: () => void; onSend: (address: string, code: string) => Promise<void> }) {
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  return (
    <SettingsDialog title={t("cloneServer.title")} onClose={() => { if (!busy) onClose(); }}>
      <form data-clone-form="" className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); if (!busy) void onSend(address.trim(), code.trim()); }}>
        <p className="text-[13px] leading-[18px] text-ink-secondary">{t("cloneServer.form.hint")}</p>
        <SettingsField label={t("cloneServer.form.address")}>
          <input data-clone-address="" autoComplete="off" spellCheck={false} inputMode="url" required disabled={busy} value={address} placeholder="https://" onChange={(event) => setAddress(event.target.value)} className={SETTINGS_INPUT} />
        </SettingsField>
        <SettingsField label={t("cloneServer.form.code")} hint={t("cloneServer.form.codeHint")}>
          <input data-clone-code="" autoComplete="off" spellCheck={false} required disabled={busy} value={code} onChange={(event) => setCode(event.target.value)} className={SETTINGS_INPUT} />
        </SettingsField>
        <p className="text-[12px] leading-4 text-ink-secondary">{t("cloneServer.form.passkey")}</p>
        {busy && <p role="status" className="text-[12px] leading-4 text-ink-secondary">{t("cloneServer.form.asking")}</p>}
        {error && <p role="alert" className="break-words text-[12px] leading-4 text-danger">{error}</p>}
        <div className="flex items-center justify-end gap-2">
          <button type="button" className="ui-button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
          <button type="submit" className="ui-button ui-button-primary gap-1.5" disabled={busy || !address.trim() || !code.trim()}>
            {busy && <Loader2 aria-hidden="true" size={14} className="animate-spin" />}{t("cloneServer.form.next")}
          </button>
        </div>
      </form>
    </SettingsDialog>
  );
}

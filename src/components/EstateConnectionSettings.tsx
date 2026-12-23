import { useEffect, useRef, useState, type Ref } from "react";
import { Check, Copy } from "lucide-react";
import type { EstateConnectionStatus, EstateEnded } from "../../shared/estate-connection";
import { formatDateTime, formatTime, namesLocale } from "@/lib/clock-time";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { ApiError } from "@/state/api";
import { api } from "@/state/store";
import { SettingRow, SettingsEmptyRow, SettingsGroup, SettingsRows, StatusDot } from "./SettingsPrimitives";
import { SettingsSkeletonRows } from "./settings/SettingsStates";

const PATH = "/api/estates/connection";
const POLL_MS = 3_000;

const ENDED: Record<EstateEnded, LocaleKey> = {
  denied: "estateConnection.ended.denied",
  code_expired: "estateConnection.ended.codeExpired",
  starter_left: "estateConnection.ended.starterLeft",
  not_saved: "estateConnection.ended.notSaved",
  failed: "estateConnection.ended.failed",
  idle: "estateConnection.ended.idle",
  max_age: "estateConnection.ended.maxAge",
  reused: "estateConnection.ended.reused",
  revoked: "estateConnection.ended.revoked",
};

type Pending = Extract<EstateConnectionStatus, { state: "pending" }>;
type Code = NonNullable<Pending["code"]>;

/** A newer server can send a reason that this page does not know. */
const endedText = (reason: EstateEnded) => t(Object.hasOwn(ENDED, reason) ? ENDED[reason] : "estateConnection.none");
const day = (at: number) => new Date(at).toLocaleDateString(namesLocale(), { year: "numeric", month: "short", day: "numeric" });
const until = (at: number) => (new Date(at).toDateString() === new Date().toDateString() ? formatTime(at) : formatDateTime(at));
const webAddress = (url: string) => /^https?:\/\//i.test(url);
const statusOf = (cause: unknown) => (cause instanceof ApiError ? cause.status : 0);

function CodeCard({ code, expiresAt, ref }: { code: Code; expiresAt: number; ref: Ref<HTMLDivElement> }) {
  const { state, copy } = useCopyFeedback(code.userCode);
  return (
    <div ref={ref} data-estate-code="" role="group" tabIndex={-1} aria-label={t("estateConnection.enterCode")} className="flex flex-col gap-2 px-4 py-3 outline-none">
      <p className="text-[13px] leading-[18px] text-ink">{t("estateConnection.enterCode")}</p>
      {webAddress(code.verificationUrl)
        ? <a href={code.verificationUrl} target="_blank" rel="noreferrer" className="self-start break-all text-[13px] leading-[18px] text-accent-text hover:underline focus-visible:underline">{code.verificationUrl}</a>
        : <span className="break-all text-[13px] leading-[18px] text-ink">{code.verificationUrl}</span>}
      <span className="flex min-w-0 items-center gap-2">
        <code className="min-w-0 select-all break-all font-mono text-[20px] leading-7 text-ink">{code.userCode}</code>
        <button type="button" onClick={copy} aria-label={t(state === "failed" ? "common.copyFailed" : "estateConnection.copyCode")}
          className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-ink-secondary hover:bg-menu-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-focus">
          {state === "copied" ? <Check size={12} className="text-success" /> : <Copy size={12} />}
        </button>
      </span>
      <p className="text-[12px] leading-4 text-ink-secondary">{t("estateConnection.codeEnds", { time: until(expiresAt) })}</p>
      <p className="text-[12px] font-medium leading-4 text-ink">{t("estateConnection.warning")}</p>
    </div>
  );
}

/** A self-hosted server's connection to the Estates service, for its admins. */
export function EstateConnectionSettings({ onState }: { onState?: (state: EstateConnectionStatus["state"]) => void } = {}) {
  const [status, setStatus] = useState<EstateConnectionStatus | null>(null);
  const [blocked, setBlocked] = useState<"missing" | "refused" | "unread" | null>(null);
  const [busy, setBusy] = useState<"start" | "stop" | null>(null);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** Counts what this page asked for. An answer to an older question is not shown. */
  const asked = useRef(0);
  /** A change of the state that comes by itself, for a screen reader. */
  const [said, setSaid] = useState("");
  const shown = useRef<EstateConnectionStatus["state"] | null>(null);
  const main = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const focusNext = useRef<"main" | "code" | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    const next = focusNext.current;
    if (!next || busy) return;
    focusNext.current = null;
    (next === "code" ? card : main).current?.focus();
  });

  const show = (next: EstateConnectionStatus) => {
    setStatus(next);
    setBlocked(null);
    if (next.state !== "connected") setAsking(false);
    if (shown.current !== null && shown.current !== next.state) {
      setError(null);
      setSaid(next.state === "connected" ? t("estateConnection.connected") : next.state === "ended" ? endedText(next.reason) : "");
    }
    shown.current = next.state;
    onState?.(next.state);
  };
  const read = async () => {
    const mine = ++asked.current;
    try {
      const next: EstateConnectionStatus = await api(PATH);
      if (alive.current && mine === asked.current) show(next);
    } catch (cause) {
      if (!alive.current || mine !== asked.current) return;
      const code = statusOf(cause);
      if (code === 403 || code === 404) {
        setStatus(null);
        setBlocked(code === 403 ? "refused" : "missing");
      } else setBlocked("unread");
    }
  };
  useEffect(() => { void read(); }, []);

  const waiting = status?.state === "pending" && busy === null;
  useEffect(() => {
    if (!waiting) return;
    let timer: number | undefined;
    let live = true;
    const next = () => {
      timer = window.setTimeout(() => { void read().finally(() => { if (live) next(); }); }, POLL_MS);
    };
    next();
    return () => { live = false; window.clearTimeout(timer); };
  }, [waiting]);

  const change = async (what: "start" | "stop") => {
    const mine = ++asked.current;
    const wasPending = status?.state === "pending";
    setBusy(what);
    setError(null);
    setNotice(null);
    try {
      const answer: EstateConnectionStatus & { revoked?: boolean } = await api(PATH, { method: what === "start" ? "POST" : "DELETE" });
      if (!alive.current || mine !== asked.current) return;
      show(answer);
      if (what === "start") focusNext.current = "code";
      else {
        focusNext.current = "main";
        const heard = answer.revoked === true;
        setNotice(t(wasPending ? heard ? "estateConnection.stopped" : "estateConnection.stoppedUnheard"
          : heard ? "estateConnection.disconnected" : "estateConnection.disconnectedUnheard"));
      }
    } catch (cause) {
      if (!alive.current || mine !== asked.current) return;
      const code = statusOf(cause);
      await read();
      if (alive.current) setError(t(code === 403 ? "estateConnection.adminOnly" : code === 409 ? "estateConnection.changed" : code === 503 ? "estateConnection.noAnswer" : "estateConnection.failed"));
    } finally {
      if (alive.current) setBusy(null);
    }
  };
  const ask = () => { setAsking(true); setError(null); setNotice(null); };

  if (blocked === "missing") return null;
  const connect = (label: LocaleKey) => (
    <button ref={main} type="button" disabled={busy !== null} onClick={() => void change("start")} className="ui-button">
      {t(busy === "start" ? "estateConnection.asking" : label)}
    </button>
  );
  const stop = <button type="button" disabled={busy !== null} onClick={() => void change("stop")} className="ui-button">{t(busy === "stop" ? "estateConnection.stopping" : "estateConnection.stop")}</button>;
  return (
    <SettingsGroup label={t("estateConnection.title")} block="estates" description={t("estateConnection.description")}>
      <span role="status" data-estate-said="" className="sr-only">{said}</span>
      <SettingsRows>
        {!status && !blocked && <SettingsSkeletonRows />}
        {blocked === "refused" && <SettingsEmptyRow>{t("estateConnection.adminOnly")}</SettingsEmptyRow>}
        {blocked === "unread" && (
          <SettingRow title={t("estateConnection.unread")}>
            <button type="button" disabled={busy !== null} onClick={() => void read()} className="ui-button">{t("common.tryAgain")}</button>
          </SettingRow>
        )}
        {status?.state === "unavailable" && <SettingRow title={t("estateConnection.unavailable")} subtitle={t("estateConnection.unavailableLine")}>{null}</SettingRow>}
        {status?.state === "none" && <SettingRow title={t("estateConnection.none")} subtitle={t("estateConnection.noneLine")}>{connect("estateConnection.connect")}</SettingRow>}
        {status?.state === "ended" && <SettingRow title={t("estateConnection.none")} subtitle={endedText(status.reason)}>{connect("estateConnection.connectAgain")}</SettingRow>}
        {status?.state === "pending" && <>
          {status.code && <CodeCard ref={card} code={status.code} expiresAt={status.expiresAt} />}
          {status.code
            ? <SettingRow title={t("estateConnection.waiting")}>{stop}</SettingRow>
            : <SettingRow title={t("estateConnection.waiting")} subtitle={t("estateConnection.otherCode", { time: until(status.expiresAt) })}>{stop}{connect("estateConnection.newCode")}</SettingRow>}
        </>}
        {status?.state === "connected" && (
          <SettingRow title={t("estateConnection.connected")}
            subtitle={<><StatusDot tone="success" />{t("estateConnection.since", { date: day(status.approvedAt) })}</>}
            message={asking ? t("estateConnection.disconnectAsk") : t("estateConnection.endsOn", { date: day(status.endsAt) })}>
            {asking ? <>
              <button type="button" disabled={busy !== null} data-danger="" onClick={() => void change("stop")} className="ui-button">{t(busy === "stop" ? "estateConnection.disconnecting" : "estateConnection.disconnect")}</button>
              <button key="cancel" type="button" autoFocus disabled={busy !== null} onClick={() => { focusNext.current = "main"; setAsking(false); }} className="ui-button">{t("common.cancel")}</button>
            </> : <button key="ask" ref={main} type="button" disabled={busy !== null} onClick={ask} className="ui-button">{t("estateConnection.disconnect")}</button>}
          </SettingRow>
        )}
        {error && <SettingsEmptyRow><span role="alert" className="text-danger">{error}</span></SettingsEmptyRow>}
        {notice && <SettingsEmptyRow><span role="status">{notice}</span></SettingsEmptyRow>}
      </SettingsRows>
    </SettingsGroup>
  );
}

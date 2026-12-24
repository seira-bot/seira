import { useCallback, useEffect, useRef, useState } from "react";
import { ScanSearch } from "lucide-react";
import { t } from "@/lib/i18n";
import { settingsOpenAction, settingsPlaceTarget } from "@/lib/ui-place-open";
import { fetchAnnoyanceCheck, formatCost, quoteAnnoyanceCheck, startAnnoyanceCheck, stopAnnoyanceCheck } from "@/lib/usage-trace";
import { useStore } from "@/state/store";
import type { AnnoyanceCheckState, AnnoyanceProvider, AnnoyanceQuote, AnnoyanceView } from "../../../shared/usage-annoyance";
import { ConfirmDialog } from "../ConfirmDialog";
import { SettingRow } from "../SettingsPrimitives";

const POLL_MS = 1_500;
const PROVIDER: Record<Exclude<AnnoyanceProvider, "custom">, string> = {
  jev: "TypeSafe Jev", workersai: "Cloudflare Workers AI", openrouter: "OpenRouter", gemini: "Google Gemini",
};
const providerOf = (quote: AnnoyanceQuote) => quote.provider === "custom" ? quote.host ?? t("decider.provider.custom")
  : quote.host ? `${PROVIDER[quote.provider]} (${quote.host})` : PROVIDER[quote.provider];
/** A refusal means the check did not start; any other failure can hide a check that did. */
const refused = (error: unknown): boolean => (error as { status?: unknown } | null)?.status === 409;

function lineFor(state: AnnoyanceCheckState, view: AnnoyanceView): string {
  const { run, missing } = state;
  if (run?.running) return t("usage.annoyed.check.running", { done: String(run.done), total: String(run.total) });
  if (missing) return t(missing === "off" ? "usage.annoyed.check.off" : "usage.annoyed.check.noKey");
  const split = view.judged === view.messages ? t("usage.annoyed.check.all")
    : t("usage.annoyed.check.split", { judged: String(view.judged), count: String(view.messages) });
  const ended = run?.ended ? t(`usage.annoyed.check.ended.${run.ended}`) : run?.failed ? t("usage.annoyed.check.failed", { count: String(run.failed) }) : "";
  return ended ? `${split}. ${ended}` : split;
}

/** Settles the period's estimates with the decision model: a quote first, and nothing is sent until the owner confirms it. */
export function AnnoyanceCheckRow({ range, view, onChecked }: { range: { from: string; to: string }; view: AnnoyanceView; onChecked: () => void }) {
  const { dispatch } = useStore();
  const [state, setState] = useState<AnnoyanceCheckState | null>(null);
  const [quote, setQuote] = useState<AnnoyanceQuote | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const checked = useRef(onChecked);
  checked.current = onChecked;
  const load = useCallback(() => fetchAnnoyanceCheck().then((next) => { if (alive.current) setState(next); return next; }).catch(() => null), []);
  useEffect(() => { alive.current = true; void load(); return () => { alive.current = false; }; }, [load]);
  const shown = useRef(range);
  useEffect(() => { shown.current = range; setNote(""); setQuote(null); }, [range]);

  const running = state?.run?.running === true;
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) checked.current();
    wasRunning.current = running;
    if (!running) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  if (!state) return null;
  const press = async (work: () => Promise<void>, trouble: (error: unknown) => string) => {
    setBusy(true);
    setNote("");
    try { await work(); } catch (error) {
      const now = await load();
      if (alive.current && !now?.run?.running) { setNote(trouble(error)); checked.current(); }
    } finally { if (alive.current) setBusy(false); }
  };
  const ask = () => press(async () => {
    const next = await quoteAnnoyanceCheck(range);
    if (!alive.current || shown.current !== range) return;
    if (next) setQuote(next);
    else { setNote(t("usage.annoyed.check.nothing")); checked.current(); }
  }, () => t("usage.annoyed.check.quoteFailed"));
  const start = (id: string) => press(async () => {
    const next = await startAnnoyanceCheck(id);
    if (!alive.current) return;
    setState(next);
    if (!next.run?.running) checked.current();
  }, (error) => t(refused(error) ? "usage.annoyed.check.startRefused" : "usage.annoyed.check.startFailed")).finally(() => { if (alive.current) setQuote(null); });
  const stop = () => press(async () => { const next = await stopAnnoyanceCheck(); if (alive.current) setState(next); }, () => "");
  const settings = settingsPlaceTarget("routing");
  const provider = quote ? providerOf(quote) : "";
  return (
    <SettingRow title={t("usage.annoyed.check.title")} subtitle={<span role="status">{note || lineFor(state, view)}</span>}>
      {running ? <button type="button" className="ui-button ui-button-md rounded-full" disabled={busy} onClick={() => void stop()}>{t("usage.annoyed.check.stop")}</button>
        : state.missing ? settings && <button type="button" className="ui-button ui-button-md rounded-full" onClick={() => dispatch(settingsOpenAction(settings))}>{t("usage.annoyed.check.openSettings")}</button>
          : view.judged < view.messages && <button type="button" className="ui-button ui-button-md rounded-full" disabled={busy} onClick={() => void ask()}>{t("usage.annoyed.check.action")}</button>}
      <ConfirmDialog open={quote !== null} tone="neutral" icon={<ScanSearch size={18} />} pending={busy}
        title={t("usage.annoyed.check.confirmTitle", { provider })} confirmLabel={t("usage.annoyed.check.confirm")}
        onCancel={() => setQuote(null)} onConfirm={() => { if (quote) void start(quote.id); }}
        body={quote && <>
          <p>{t("usage.annoyed.check.confirmBody", { provider })}</p>
          <ul className="mt-2 flex flex-col gap-0.5 text-ink" data-usage-annoyed-quote="">
            <li>{t("usage.annoyed.check.confirmCount", { count: String(quote.messages) })}</li>
            {quote.model && <li className="break-all">{t("usage.annoyed.check.confirmModel", { model: quote.model })}</li>}
            <li>{quote.costUsd === null ? t("usage.annoyed.check.confirmNoCost", { provider }) : t("usage.annoyed.check.confirmCost", { cost: formatCost(quote.costUsd) })}</li>
          </ul>
          {quote.left > 0 && <p className="mt-2">{t("usage.annoyed.check.confirmLeft", { count: String(quote.left) })}</p>}
        </>} />
    </SettingRow>
  );
}

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Check, Copy, Loader2, X } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { t } from "@/lib/i18n";
import { formatTime } from "@/lib/clock-time";
import { useCopyFeedback } from "@/lib/copy-text";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { personCodeErrorKey, requestPersonCode, type PersonCodeOffer, type PersonRole } from "@/lib/person-code";
import { Layer } from "./Layer";
import { PhoneAppLink } from "./PhoneAppLink";

function CopyButton({ text, label }: { text: string; label: "personCode.copyCode" | "remote.serverPairing.copyLink" }) {
  const { state, copy } = useCopyFeedback(text);
  return (
    <button type="button" onClick={copy} className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[12px] text-ink-secondary hover:bg-control hover:text-ink">
      {state === "copied" ? <Check size={13} className="text-success" aria-hidden="true" /> : state === "failed" ? <X size={13} className="text-danger" aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      {t(state === "copied" ? "people.copied" : state === "failed" ? "common.copyFailed" : label)}
    </button>
  );
}

export function PersonCodePanel({ entry, role, onClose }: { entry: string; role: PersonRole; onClose: () => void }) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const attempt = useRef(0);
  const [offer, setOffer] = useState<PersonCodeOffer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  useModalDialog(dialogRef, onClose);

  const load = useCallback(async () => {
    const mine = ++attempt.current;
    setBusy(true);
    setError(null);
    try {
      const next = await requestPersonCode(entry, role);
      if (attempt.current !== mine) return;
      setOffer(next);
    } catch (cause) {
      if (attempt.current !== mine) return;
      setOffer(null);
      setError(t(personCodeErrorKey(cause), { email: entry }));
    } finally {
      if (attempt.current === mine) setBusy(false);
    }
  }, [entry, role]);

  useEffect(() => {
    void load();
    return () => { attempt.current += 1; };
  }, [load]);

  const qrValue = offer ? offer.inviteUrl ?? offer.url : null;
  return (
    <Layer modal>
      <div className="ui-scrim fixed inset-0 z-[70] flex items-center justify-center p-4">
        <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} data-person-code-dialog
          className="ui-modal flex max-h-full w-full max-w-[440px] flex-col gap-4 overflow-y-auto p-5 text-ink shadow-2xl outline-none animate-pop-in motion-reduce:animate-none">
          <h2 id={titleId} dir="auto" className="min-w-0 break-words text-[17px] font-semibold">{t("personCode.title", { email: entry })}</h2>
          {busy && !offer && (
            <p role="status" className="flex items-center gap-2 text-[13px] text-ink-secondary"><Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />{t("personCode.loading")}</p>
          )}
          {error && <p role="alert" data-person-code-error className="text-[13px] text-danger">{error}</p>}
          {offer && (
            <div className="flex flex-col gap-4" aria-busy={busy}>
              <p dir="auto" className="text-[13px] leading-5 text-ink-secondary">{t("personCode.body", { email: entry, time: formatTime(offer.expiresAt) })}</p>
              <div className="flex items-center gap-2">
                <div data-person-code className="min-w-0 flex-1 select-all break-all font-mono text-[22px] font-medium tracking-[0.08em] text-ink tabular-nums">{offer.code}</div>
                <CopyButton text={offer.code} label="personCode.copyCode" />
              </div>
              {offer.url ? (
                <div className="flex items-center gap-2">
                  <code data-person-code-link className="min-w-0 flex-1 select-all break-all text-[12px] text-ink-secondary">{offer.url}</code>
                  <CopyButton text={offer.url} label="remote.serverPairing.copyLink" />
                </div>
              ) : <p className="text-[12px] leading-4 text-ink-secondary">{t("personCode.typeIt")}</p>}
              {qrValue && (
                <div className="flex flex-col items-center gap-2">
                  <div data-person-code-qr className="rounded-[12px] bg-white p-3">
                    <QRCodeSVG value={qrValue} size={168} level="M" bgColor="#ffffff" fgColor="#111111" title={t("personCode.qr")} />
                  </div>
                  <p className="text-[12px] leading-4 text-ink-secondary">{t("personCode.qr")}</p>
                  <PhoneAppLink />
                </div>
              )}
            </div>
          )}
          <div className="flex items-center justify-end gap-2">
            <button type="button" className="ui-button me-auto" disabled={busy} onClick={() => void load()}>{t("personCode.again")}</button>
            <button type="button" className="ui-button ui-button-primary" onClick={onClose}>{t("common.done")}</button>
          </div>
        </div>
      </div>
    </Layer>
  );
}

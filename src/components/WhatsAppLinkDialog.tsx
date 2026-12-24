import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, Loader2 } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";

import { cn } from "@/lib/cn";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { spokenLinkCode, type WhatsAppLinkMethod } from "../../shared/whatsapp-link";
import type { WhatsAppLinkControls, WhatsAppLinkProblem } from "@/lib/whatsapp-link";
import { WhatsAppLinkWho } from "./WhatsAppLinkWho";

const METHODS: readonly WhatsAppLinkMethod[] = ["qr", "code"];
const FOCUSABLE = "button:not([disabled]), input:not([disabled]), select:not([disabled]), [href]";

const pill = "inline-flex h-8 shrink-0 items-center justify-center gap-2 rounded-full bg-control/80 px-3 text-[13px] font-medium leading-5 text-ink transition-colors hover:bg-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";
const primaryPill = "inline-flex h-8 shrink-0 items-center justify-center gap-2 rounded-full bg-ink px-3 text-[13px] font-medium leading-5 text-app transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50";

function Steps({ items }: { items: readonly ReactNode[] }) {
  return (
    <ol className="flex flex-col gap-2">
      {items.map((item, index) => (
        <li key={index} className="flex items-start gap-2.5 text-[13px] leading-5 text-ink-secondary">
          <span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center rounded-full bg-raised text-[12px] font-medium text-ink tabular-nums">{index + 1}</span>
          <span className="min-w-0">{item}</span>
        </li>
      ))}
    </ol>
  );
}

function MethodSwitch({ method, onChange }: { method: WhatsAppLinkMethod; onChange: (method: WhatsAppLinkMethod) => void }) {
  return (
    <div role="group" aria-label={t("apps.whatsapp.link.method")} className="grid grid-cols-2 gap-1 rounded-full bg-raised p-1">
      {METHODS.map((value) => (
        <button
          key={value}
          type="button"
          aria-pressed={method === value}
          onClick={() => onChange(value)}
          className={cn(
            "h-8 rounded-full px-3 text-[13px] font-medium leading-5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
            method === value ? "bg-panel text-ink shadow-sm" : "text-ink-secondary hover:text-ink",
          )}
        >
          {t(value === "qr" ? "apps.whatsapp.link.method.qr" : "apps.whatsapp.link.method.code")}
        </button>
      ))}
    </div>
  );
}

function CodeBox({ code }: { code: string }) {
  const { state, copy } = useCopyFeedback(code);
  return (
    <div className="flex items-center justify-between gap-3 rounded-xl bg-raised px-4 py-3">
      <span role="img" aria-label={spokenLinkCode(code)} className="font-mono text-[22px] font-semibold leading-7 tracking-[0.08em] text-ink">{code}</span>
      <button type="button" onClick={copy} className={pill}>
        {state === "copied" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        <span>{state === "copied" ? t("chat.copyMessageDone") : state === "failed" ? t("common.copyFailed") : t("common.copy")}</span>
      </button>
    </div>
  );
}

const PROBLEM_TEXT = {
  expired: "apps.whatsapp.link.expired",
  failed: "apps.whatsapp.link.failed",
  busy: "apps.whatsapp.link.busy",
  not_running: "apps.whatsapp.link.notRunning",
  not_available_here: "apps.whatsapp.link.notHere",
  already_linked: "apps.whatsapp.link.alreadyLinked",
  other_phone: "apps.whatsapp.link.otherPhone",
} as const satisfies Record<WhatsAppLinkProblem, string>;

function Waiting() {
  return (
    <span className="inline-flex items-center justify-center gap-2 text-[13px] leading-5 text-ink-secondary">
      <Loader2 size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
      {t("apps.whatsapp.link.waiting")}
    </span>
  );
}

const Problem = ({ problem, name }: { problem: WhatsAppLinkProblem; name: string | undefined }) => (
  <p role="alert" className="text-[13px] leading-5 text-danger">{t(PROBLEM_TEXT[problem], { name: name ?? "WhatsApp" })}</p>
);

/** The place of the QR code has one size, so the dialog does not jump when the code comes, changes or runs out. */
function QrBox({ link }: { link: WhatsAppLinkControls }) {
  const { qr, problem, problemName, newQr } = link;
  if (!qr) {
    return (
      <div className="flex h-[218px] w-full flex-col items-center justify-center gap-3 rounded-xl bg-raised p-4 text-center">
        {problem ? <Problem problem={problem} name={problemName} /> : <span role="status"><Waiting /></span>}
        {problem && problem !== "not_available_here" && <button type="button" onClick={newQr} className={primaryPill}>{t("apps.whatsapp.link.newCode")}</button>}
      </div>
    );
  }
  return (
    <div className="flex h-[218px] flex-col items-center gap-2">
      <div role="img" aria-label={t("apps.whatsapp.link.qrAria")} className="rounded-xl bg-white p-3">
        <QRCodeSVG value={qr.value} size={168} marginSize={0} />
      </div>
      <p className="text-[12px] leading-4 text-ink-tertiary tabular-nums">{t("apps.whatsapp.link.qrTimer", { seconds: qr.secondsLeft })}</p>
    </div>
  );
}

/**
 * The dialog that links a number: a QR code to scan or a code to type on the phone, then who handles the number.
 * It shows what it is given and links nothing itself. Once the number is linked, closing the dialog keeps it, with nobody to handle it yet.
 * A number that is linked again has its name and its bots already, so it skips the second step.
 */
export function WhatsAppLinkDialog({ open, link, again, onClose, onDone }: {
  open: boolean;
  link: WhatsAppLinkControls;
  /** The name of the number that is linked again. */
  again?: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const { stage } = link;
  const leave = async (withoutHolders: boolean) => {
    if (stage === "link") return onClose();
    const number = await link.finish(withoutHolders);
    if (number) onDone();
  };
  const closeAction = useRef(() => leave(true));
  closeAction.current = () => leave(true);

  useEffect(() => {
    if (!open) return undefined;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    // Capture phase, and stop the key here: the Apps panel behind this dialog listens for Escape and Tab on window too.
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        void closeAction.current();
        return;
      }
      if (event.key !== "Tab") return;
      event.stopPropagation();
      const controls = [...(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (!first || !last) {
        event.preventDefault();
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (opener?.isConnected) opener.focus();
    };
  }, [open]);

  const doneAction = useRef(onDone);
  doneAction.current = onDone;
  useEffect(() => {
    if (open && link.linkedAgain) doneAction.current();
  }, [open, link.linkedAgain]);

  // The dialog changes from the link step to the next one in place, so the focus moves to its first control.
  useEffect(() => {
    if (open && stage === "who") dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
  }, [open, stage]);

  // "New code" goes away when it is pressed, and the focus with it.
  useEffect(() => {
    if (open && !link.problem && document.activeElement === document.body) dialogRef.current?.querySelector<HTMLElement>("[aria-pressed=true]")?.focus();
  }, [open, link.problem]);

  if (!open) return null;
  const { method, code, phone, phoneInvalid } = link;

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/55 p-4" onMouseDown={(event) => event.target === event.currentTarget && void leave(true)}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="whatsapp-link-title"
        data-look="dialog"
        data-whatsapp-link={method}
        className="flex max-h-full w-full max-w-[400px] flex-col gap-4 overflow-y-auto rounded-2xl border border-hairline/50 bg-panel p-5 shadow-2xl"
      >
        <div className="flex items-baseline justify-between gap-3">
          <h2 id="whatsapp-link-title" className="text-[15px] font-semibold text-ink">{again === undefined ? t("apps.whatsapp.link.title") : t("apps.whatsapp.link.againTitle", { name: again })}</h2>
          {again === undefined && <span className="shrink-0 text-[12px] leading-4 text-ink-tertiary">{t("apps.whatsapp.link.step", { step: stage === "who" ? 2 : 1 })}</span>}
        </div>
        {stage === "link" && <MethodSwitch method={method} onChange={link.setMethod} />}

        {stage === "who" ? (
          <WhatsAppLinkWho link={link} />
        ) : method === "qr" ? (
          <div className="flex flex-col gap-4">
            <QrBox link={link} />
            <Steps items={[t("apps.whatsapp.link.qr.step1"), t("apps.whatsapp.link.qr.step2"), t("apps.whatsapp.link.qr.step3")]} />
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <form
              className="flex flex-col gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                link.getCode();
              }}
            >
              <label htmlFor="whatsapp-link-phone" className="text-[13px] font-medium leading-5 text-ink">{t("apps.whatsapp.link.phone")}</label>
              <div className="flex items-center gap-2">
                <input
                  id="whatsapp-link-phone"
                  type="tel"
                  inputMode="tel"
                  autoComplete="off"
                  value={phone}
                  aria-invalid={phoneInvalid}
                  aria-describedby="whatsapp-link-phone-note"
                  onChange={(event) => link.setPhone(event.target.value)}
                  className="h-8 min-w-0 flex-1 rounded-lg bg-raised px-3 font-mono text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                />
                <button type="submit" className={primaryPill}>{t("apps.whatsapp.link.getCode")}</button>
              </div>
              <p id="whatsapp-link-phone-note" role={phoneInvalid ? "alert" : undefined} className={cn("text-[12px] leading-4", phoneInvalid ? "text-danger" : "text-ink-tertiary")}>
                {t(phoneInvalid ? "apps.whatsapp.link.phoneError" : "apps.whatsapp.link.phoneHint")}
              </p>
            </form>
            {/* Always there, so a screen reader hears each change: first the wait, then the code. */}
            <div role="status" className={link.waiting ? "flex" : "sr-only"}>{link.waiting ? <Waiting /> : code && `${t("apps.whatsapp.link.yourCode")}: ${spokenLinkCode(code)}`}</div>
            {link.problem && <Problem problem={link.problem} name={link.problemName} />}
            {code && (
              <div className="flex flex-col gap-1.5">
                <span className="text-[13px] font-medium leading-5 text-ink">{t("apps.whatsapp.link.yourCode")}</span>
                <CodeBox code={code} />
              </div>
            )}
            <Steps items={[t("apps.whatsapp.link.code.step1"), t("apps.whatsapp.link.code.step2")]} />
          </div>
        )}

        <div className="flex justify-end">
          {stage === "who" ? (
            <button type="button" disabled={!link.setupReady || link.saving} onClick={() => void leave(false)} className={primaryPill}>{t("common.done")}</button>
          ) : (
            <button type="button" onClick={onClose} className={pill}>{t("common.cancel")}</button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

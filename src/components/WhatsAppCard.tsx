import { useEffect, useMemo, useRef, useState } from "react";
import { Check, CircleAlert, Loader2 } from "lucide-react";

import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { useWhatsAppChatsFixture } from "@/lib/whatsapp-chats-fixture";
import { useWhatsAppImports } from "@/lib/whatsapp-imports";
import { useWhatsAppInstall } from "@/lib/whatsapp-install";
import { useWhatsAppLink, whatsappSetupBots, whatsappSetupDepartments } from "@/lib/whatsapp-link";
import { useWhatsAppNumbers } from "@/lib/whatsapp-numbers";
import { WhatsAppImportCards } from "./WhatsAppImportCards";
import { WhatsAppLinkDialog } from "./WhatsAppLinkDialog";
import { WhatsAppNumbersPage } from "./WhatsAppNumbersPage";
import { WHATSAPP_INSTALL_STEPS, whatsappInstallShare, type WhatsAppInstall, type WhatsAppInstallStep } from "../../shared/whatsapp-app";

const pill = "inline-flex h-7 min-w-[64px] shrink-0 items-center justify-center gap-2 rounded-full bg-control/80 px-3 text-[13px] font-medium leading-5 text-ink transition-colors hover:bg-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";
const primaryPill = "inline-flex h-7 min-w-[64px] shrink-0 items-center justify-center gap-2 rounded-full bg-ink px-3 text-[13px] font-medium leading-5 text-app transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";

/** What the card's search box matches. */
export const WHATSAPP_CARD_SEARCH = "whatsapp chat chats customers number messages";

const size = (value: number) => value.toLocaleString(activeLocale(), { maximumFractionDigits: 1 });

/** The WhatsApp logo on its green plate: the one place a raw colour is used, because it is a third party's logo. */
export function WhatsAppIcon() {
  return (
    <svg viewBox="0 0 40 40" className="size-10 shrink-0 rounded-[8px]" aria-hidden="true">
      <rect width="40" height="40" rx="10" fill="#25D366" />
      <path transform="translate(8 8) scale(1)" fill="#fff" d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z" />
    </svg>
  );
}

function progressLine(state: Extract<WhatsAppInstall, { phase: "installing" }>): string {
  if (state.step === "download") return t("apps.whatsapp.installing", { done: size(state.doneMb), total: size(state.totalMb) });
  return state.step === "check" ? t("common.checking") : t("apps.whatsapp.starting");
}

function StepList({ current }: { current: WhatsAppInstallStep }) {
  const at = WHATSAPP_INSTALL_STEPS.indexOf(current);
  return (
    <ol aria-label={t("apps.whatsapp.steps")} className="flex gap-3 text-[12px] leading-4 text-ink-tertiary">
      {WHATSAPP_INSTALL_STEPS.map((step, index) => (
        <li key={step} aria-current={step === current ? "step" : undefined} className={cn(index < at && "text-ink-secondary", step === current && "font-medium text-ink")}>
          {t(`apps.whatsapp.step.${step}` as const)}
        </li>
      ))}
    </ol>
  );
}

/** The WhatsApp card in Apps for each place the install can be in. It shows what it is given and starts nothing itself. */
export function WhatsAppCard({ state, advanced, onInstall, onInstallFromFile, onLink, onOpenNumbers }: {
  state: WhatsAppInstall;
  advanced: boolean;
  onInstall: () => void;
  onInstallFromFile: (file: File) => void;
  /** Opens the dialog that links a number. Without it the installed card has no button. */
  onLink?: () => void;
  /** Opens the page with the linked numbers. Without it the installed card has no Numbers button. */
  onOpenNumbers?: () => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const wide = state.phase === "installing" || state.phase === "failed";
  const description = state.phase === "installed" ? t("apps.whatsapp.installed") : t("apps.whatsapp.description");
  const failed = state.phase === "failed" ? state : null;

  return (
    <div
      data-app-tile="whatsapp"
      data-whatsapp-state={state.phase}
      role="group"
      aria-label={t("apps.whatsapp.title")}
      className={cn("flex min-w-0 flex-col gap-2 rounded-xl px-2 py-2 transition-colors hover:bg-raised/40 motion-reduce:transition-none", wide && "@xl:col-span-2")}
    >
      <div className="flex items-center gap-3">
        <WhatsAppIcon />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold leading-5 text-ink">{t("apps.whatsapp.title")}</span>
            {state.phase === "installed" && <Check size={13} strokeWidth={2.5} className="shrink-0 text-success" aria-label={t("apps.whatsapp.installedMark")} />}
          </div>
          <p className="truncate text-[13px] leading-[18px] text-ink-secondary" title={description}>{description}</p>
        </div>
        {state.phase === "idle" && (
          <button type="button" onClick={onInstall} className={primaryPill}>{t("apps.whatsapp.install", { size: size(state.totalMb) })}</button>
        )}
      </div>

      <div className="ps-[52px]">
        {state.phase === "idle" && <p className="text-[12px] leading-4 text-ink-tertiary">{t("apps.whatsapp.installsOn")}</p>}

        {state.phase === "installed" && (onOpenNumbers || onLink) && (
          <div className="flex flex-wrap items-center gap-2">
            {onOpenNumbers && <button type="button" onClick={onOpenNumbers} className={pill}>{t("apps.whatsapp.numbers")}</button>}
            {onLink && <button type="button" onClick={onLink} className={primaryPill}>{t("apps.whatsapp.link")}</button>}
          </div>
        )}

        {state.phase === "installing" && (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[13px] leading-5 text-ink">
              <span role="status" className="inline-flex items-center gap-2 tabular-nums">
                {state.step !== "download" && <Loader2 size={13} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />}
                {progressLine(state)}
              </span>
              <span className="text-[12px] leading-4 text-ink-tertiary">{t("rail.thisComputer")}</span>
            </div>
            <div
              role="progressbar"
              aria-label={t("apps.whatsapp.progressLabel")}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(whatsappInstallShare(state) * 100)}
              className="h-1 overflow-hidden rounded-full bg-raised"
            >
              <div className="h-full rounded-full bg-accent transition-[width] duration-300 motion-reduce:transition-none" style={{ width: `${whatsappInstallShare(state) * 100}%` }} />
            </div>
            <StepList current={state.step} />
          </div>
        )}

        {failed && (
          <div className="flex flex-col gap-2">
            <div role="alert" className="flex items-start gap-2">
              <CircleAlert size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-danger" />
              <p className="text-[13px] leading-5 text-ink">{t(failed.reason === "check" ? "apps.whatsapp.error.check" : "apps.whatsapp.error.download")}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" onClick={onInstall} className={primaryPill}>{t("apps.whatsapp.tryAgain")}</button>
              {advanced && (
                <>
                  <button type="button" onClick={() => fileInput.current?.click()} className={pill}>{t("apps.whatsapp.installFromFile")}</button>
                  <input
                    ref={fileInput}
                    type="file"
                    tabIndex={-1}
                    aria-hidden="true"
                    className="hidden"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file) onInstallFromFile(file);
                      event.target.value = "";
                    }}
                  />
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** The card in the Apps panel while the preview is on. `onShown` hears if there is a card: only an owner or admin gets
 * one, and only when this computer can have WhatsApp. */
export function WhatsAppAppsCard({ onShown, bots, sections }: {
  onShown?: (shown: boolean) => void;
  bots: readonly { id: string; name: string; section?: string; movedTo?: unknown }[];
  /** The names of the departments. */
  sections: readonly string[];
}) {
  const advanced = useAdvancedMode();
  const { state, install, installFromFile } = useWhatsAppInstall(useOwnerOrAdmin() === true);
  const shown = state !== null;
  useEffect(() => onShown?.(shown), [onShown, shown]);
  const [linking, setLinking] = useState(false);
  /** The number that the dialog links again. */
  const [again, setAgain] = useState<{ id: string; name: string }>();
  const openLink = (number?: { id: string; name: string }) => {
    setAgain(number);
    setLinking(true);
  };
  const setupBots = useMemo(() => whatsappSetupBots(bots), [bots]);
  const departments = useMemo(() => whatsappSetupDepartments(bots, sections), [bots, sections]);
  const link = useWhatsAppLink(linking, setupBots, departments, again?.id);
  const [numbersOpen, setNumbersOpen] = useState(false);
  const numbers = useWhatsAppNumbers(numbersOpen, bots);
  const chats = useWhatsAppChatsFixture();
  const { imports, close: closeImport, refresh: refreshImports } = useWhatsAppImports(state?.phase === "installed");
  if (!state) return null;
  const importCards = <WhatsAppImportCards imports={imports} onClose={closeImport} />;
  return (
    <>
      <WhatsAppCard state={state} advanced={advanced} onInstall={install} onInstallFromFile={installFromFile} onLink={() => openLink()} onOpenNumbers={() => setNumbersOpen(true)} />
      {imports.length > 0 && !numbersOpen && <div className="min-w-0 px-2 @xl:col-span-2">{importCards}</div>}
      <WhatsAppNumbersPage open={numbersOpen} controls={{ ...numbers, ...chats }} notice={importCards} suspended={linking} onLink={openLink} onClose={() => setNumbersOpen(false)} />
      <WhatsAppLinkDialog
        open={linking}
        link={link}
        onClose={() => setLinking(false)}
        again={again?.name}
        onDone={() => {
          refreshImports();
          setLinking(false);
          setNumbersOpen(true);
        }}
      />
    </>
  );
}

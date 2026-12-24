import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, Check, ChevronDown, ChevronRight, ListChecks, Lock, type LucideIcon } from "lucide-react";

import { approvalModeFor, type ApprovalMode } from "../../shared/approval-mode";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { APPROVAL_LEVELS_URL, openExternalLink } from "@/lib/app-links";
import { approvalModeOptionsFor, approvalModeSelectionRequiresLocalDesktop, shownApprovalMode, simpleApprovalName } from "@/lib/approval-mode-options";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { effectivePlace, personPin, PLACES, placeLabelKey, type Place } from "@/lib/place";
import { placeHasIssue } from "@/lib/place-view";
import { ui } from "@/lib/ui-anchor";
import type { Bot, Task } from "@/state/store";
import { ChatRoom, useChatFullness } from "./ComposerContextMenu";
import { MENU_ITEM_SEPARATOR, MENU_SHEET } from "./menu-recipe";
import { PlaceIcon } from "./PlaceIcon";
import { PLACE_DESCRIPTION, usePlaceViews } from "./PlaceChip";
import type { ApprovalChoice } from "./thread-approval";

export interface ComposerSetupProps {
  bot: Bot;
  task?: Pick<Task, "surface" | "surfaceAuto"> | null;
  /** Pins this chat to a place, or follows the bot again. Left out where this chat can't choose one. */
  onPin?: (surface: Place | null) => void;
  approval?: ApprovalChoice;
  /** The level the bot itself has: what Use its defaults goes back to. */
  defaultApproval: ApprovalMode;
}

/** The place and the access level of this chat in words, for the chip and the phone's + menu. */
export function useSetupWords({ bot, task, onPin, approval }: Omit<ComposerSetupProps, "defaultApproval">) {
  const simple = !useAdvancedMode();
  const place = effectivePlace(bot, task);
  const mode = approval && shownApprovalMode(approval.driverKind, approvalModeFor({ approvalMode: approval.approvalMode, autoApprove: approval.autoApprove }));
  const option = approval && approvalModeOptionsFor(approval.driverKind).find((one) => one.mode === mode);
  const access = mode && (simple || !option ? simpleApprovalName(mode, approval.driverKind) : option.label);
  const where = onPin && place !== "off" ? t(placeLabelKey(place)) : undefined;
  return { place, mode, where, access, words: [where, access].filter(Boolean).join(", ") };
}

const CHIP = "flex h-8 min-w-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-[13px] font-medium text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink aria-expanded:bg-ink/[0.08] aria-expanded:text-ink @max-[440px]/composer:size-8 @max-[440px]/composer:justify-center @max-[440px]/composer:px-0";

/** One chip for where the bot works in this chat and when it asks first, and the panel that changes both. */
export function ComposerSetup(props: ComposerSetupProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const { place, where, access, words } = useSetupWords(props);
  const close = (refocus = true) => { setOpen(false); if (refocus) trigger.current?.focus(); };
  usePopoverDismiss(open, root, () => close());
  if (!words) return null;
  const label = t("composer.setup.chip", { name: props.bot.name, words });
  return (
    <div ref={root} className="flex min-w-0">
      <button ref={trigger} type="button" data-ui={ui("composer.setup")} data-composer-setup aria-haspopup="dialog" aria-expanded={open} aria-label={label} title={label}
        onClick={() => setOpen((value) => !value)} className={CHIP}>
        <PlaceIcon place={place} size={15} className="shrink-0" aria-hidden="true" />
        <span className="flex min-w-0 items-center gap-1.5 @max-[440px]/composer:hidden">
          {where && <span className="truncate">{where}</span>}
          {where && access && <span aria-hidden="true" className="size-[3px] shrink-0 rounded-full bg-current" />}
          {access && <span className="truncate">{access}</span>}
          <ChevronDown size={14} className="shrink-0" aria-hidden="true" />
        </span>
      </button>
      {open && (
        // Placed against the message box, not the chip, so a narrow chat never cuts it off. A narrow chat has a header of two rows.
        <SetupPanel {...props} onClose={close}
          className={cn("animate-pop-in absolute bottom-full start-0 z-50 mb-2 max-h-[min(36rem,calc(100dvh-12rem))] @max-[440px]/composer:max-h-[min(36rem,calc(100dvh-14.5rem))] w-full max-w-[664px] overflow-y-auto overscroll-contain", MENU_SHEET)} />
      )}
    </div>
  );
}

/** The same panel as a phone's bottom sheet, opened from its + menu. */
export function ComposerSetupSheet({ onClose, ...props }: ComposerSetupProps & { onClose: () => void }) {
  return createPortal(
    <>
      <div aria-hidden="true" data-setup-scrim onClick={onClose} className="fixed inset-0 z-[59] animate-fade-in bg-black/40" />
      <SetupPanel {...props} onClose={onClose} touch
        className={cn(MENU_SHEET, "animate-sheet-up fixed left-[var(--rail-beside,0px)] right-0 bottom-0 z-[60] max-h-[85dvh] overflow-y-auto overscroll-contain rounded-t-[20px] rounded-b-none px-3 pb-[max(12px,env(safe-area-inset-bottom))] pt-2")} />
    </>,
    document.body,
  );
}

function SetupPanel({ bot, task, onPin, approval, defaultApproval, className, onClose, touch = false }: ComposerSetupProps & { className: string; onClose: (refocus?: boolean) => void; touch?: boolean }) {
  const panel = useRef<HTMLDivElement>(null);
  const [showRoom, setShowRoom] = useState(false);
  const simple = !useAdvancedMode();
  const fullness = useChatFullness(bot);
  useEffect(() => { panel.current?.focus({ preventScroll: true }); }, []);
  const off = effectivePlace(bot, task) === "off";
  const busy = Boolean(bot.busy);
  const pin = personPin(task);
  const mode = approval && shownApprovalMode(approval.driverKind, approvalModeFor({ approvalMode: approval.approvalMode, autoApprove: approval.autoApprove }));
  const trusted = approval?.trustedModesAvailable ?? true;
  const localOnly = Boolean(mode && approvalModeSelectionRequiresLocalDesktop(mode, trusted));
  const resetsPlace = Boolean(onPin && pin && !busy && !off);
  const resetsAccess = Boolean(approval && !localOnly && approvalModeFor(approval) !== defaultApproval && (trusted || defaultApproval !== "custom"));
  const pickLevel = (level: ApprovalMode) => {
    if (level !== mode && approval?.confirmsFirst?.(level)) onClose();
    approval?.onSelect(level);
  };
  // What the button goes back to, so one click never raises a level without a word about it.
  const defaults = [resetsPlace && t(placeLabelKey(bot.computer ?? "auto")), approval && resetsAccess && simpleApprovalName(shownApprovalMode(approval.driverKind, defaultApproval), approval.driverKind)].filter(Boolean).join(", ");
  const title = t("composer.setup.title", { name: bot.name });
  const nameHere = { name: bot.name };
  return (
    <div ref={panel} role="dialog" tabIndex={-1} aria-label={title} data-setup-panel className={cn(className, "outline-none")}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); if (showRoom) setShowRoom(false); else onClose(); } }}>
      {showRoom ? (
        <div className="p-2">
          <button type="button" onClick={() => setShowRoom(false)} className="mb-2 -ms-1.5 flex h-8 items-center gap-1.5 rounded-md px-1.5 text-[13px] font-medium text-ink-secondary hover:bg-menu-hover hover:text-ink">
            <ArrowLeft size={15} className="rtl:-scale-x-100" aria-hidden="true" />{title}
          </button>
          <ChatRoom bot={bot} onDone={() => onClose()} />
        </div>
      ) : (
        <>
          {touch && <span aria-hidden="true" className="mx-auto mb-1 h-1 w-9 shrink-0 rounded-full bg-ink/15" />}
          {onPin && (busy || off) && (
            <p role="status" className="mx-1.5 mb-1 mt-1 flex items-center gap-2.5 rounded-lg bg-ink/[0.05] px-3 py-2.5 text-[13px] leading-[18px] text-ink">
              <Lock size={15} className="shrink-0 text-ink-secondary" aria-hidden="true" />{off ? t("place.offHint") : t("composer.setup.locked", nameHere)}
            </p>
          )}
          <div className={cn("grid gap-x-2 gap-y-2", onPin && approval && !touch && "@min-[560px]/composer:grid-cols-2")}>
            {onPin && <PlaceColumn bot={bot} pin={pin} locked={busy || off} onPin={onPin} />}
            {approval && (
              <Column title={t("composer.setup.asks")}>
                {approvalModeOptionsFor(approval.driverKind, trusted).map((option) => (
                  <Option key={option.mode} value={`access:${option.mode}`} Icon={option.Icon} label={simple ? simpleApprovalName(option.mode, approval.driverKind) : option.label} note={option.description}
                    selected={option.mode === mode} disabled={localOnly} onSelect={() => pickLevel(option.mode)} />
                ))}
                {localOnly && <p className="px-2.5 py-1 text-[12px] leading-4 text-ink-secondary">{t("approvalMode.customLocalOnlyDot")}</p>}
              </Column>
            )}
          </div>
          <div role="separator" className={cn(MENU_ITEM_SEPARATOR, "mt-1")} />
          <div className="flex flex-wrap items-center gap-x-1 gap-y-0.5 px-1">
            {fullness.offers && (
              <FooterButton data-setup-room onClick={() => setShowRoom(true)}>
                {fullness.percent === undefined ? t("composer.full.make") : t("composer.full.chip", { percent: fullness.percent })}<ChevronRight size={14} className="rtl:-scale-x-100" aria-hidden="true" />
              </FooterButton>
            )}
            {approval?.onManageCommandAllowlist && (
              <FooterButton data-setup-allowlist onClick={() => { onClose(); approval.onManageCommandAllowlist?.(); }}>
                <ListChecks size={15} aria-hidden="true" />{t("commandAllowlist.title")}
              </FooterButton>
            )}
            {approval && <FooterButton onClick={() => void openExternalLink(APPROVAL_LEVELS_URL)}>{t("approvalMode.learnMore")}</FooterButton>}
          </div>
          <div className="flex items-center gap-3 px-2.5 pb-1.5 pt-0.5">
            <p className="min-w-0 flex-1 text-[13px] leading-[18px] text-ink-secondary">{t("composer.setup.scope")}{busy && approval ? ` ${t("composer.setup.next")}` : ""}</p>
            <button type="button" data-setup-defaults disabled={!resetsPlace && !resetsAccess} title={defaults || undefined}
              onClick={() => { if (resetsPlace) onPin?.(null); if (resetsAccess) pickLevel(defaultApproval); }}
              className="shrink-0 rounded-md px-2 py-1.5 text-[13px] font-medium text-ink hover:bg-menu-hover disabled:opacity-45 disabled:hover:bg-transparent">
              {t("composer.setup.defaults", nameHere)}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function PlaceColumn({ bot, pin, locked, onPin }: { bot: Bot; pin: Place | undefined; locked: boolean; onPin: (surface: Place | null) => void }) {
  const places = usePlaceViews(bot);
  const botDefault = bot.computer ?? "auto";
  const followsAuto = botDefault === "auto";
  const choose = (surface: Place | null) => { if (surface !== (pin ?? null)) onPin(surface); };
  return (
    <Column title={t("composer.setup.where", { name: bot.name })} faded={locked}>
      <Option value="place:follow" icon={<PlaceIcon place={botDefault} size={17} aria-hidden="true" />} label={followsAuto ? t("composer.setup.auto") : t("place.followBot")}
        note={followsAuto ? t("place.autoDetail") : t("place.followBotDetail", { place: t(placeLabelKey(botDefault)) })} selected={!pin} disabled={locked} onSelect={() => choose(null)} />
      {ORDER.filter((place) => places[place].listed).map((place) => {
        const { view, reachable, policy } = places[place];
        return (
          <Option key={place} value={`place:${place}`} icon={<PlaceIcon place={place} size={17} aria-hidden="true" />} label={t(placeLabelKey(place))}
            note={!policy ? t("place.unavailable") : placeHasIssue(view) ? view.short : t(PLACE_DESCRIPTION[place])}
            title={!policy ? t("place.unavailable") : placeHasIssue(view) ? view.line : undefined}
            selected={pin === place} disabled={locked || !reachable} onSelect={() => choose(place)} />
        );
      })}
    </Column>
  );
}

const ORDER: readonly Place[] = ["browser", ...PLACES.filter((place) => place !== "browser")];

/** A named list of choices, one of which is on. The arrow keys move between them; Enter or Space picks. */
function Column({ title, faded = false, children }: { title: string; faded?: boolean; children: ReactNode }) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)')];
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    event.preventDefault();
    rows[(at + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]?.focus();
  };
  return (
    <div role="radiogroup" aria-label={title} onKeyDown={onKeyDown} className="flex min-w-0 flex-col gap-0.5">
      <div className={cn("px-2.5 pb-1 pt-2 text-[13px] font-semibold leading-[18px]", faded ? "text-ink-secondary" : "text-ink")}>{title}</div>
      {children}
    </div>
  );
}

function Option({ value, Icon, icon, label, note, title, selected, disabled = false, onSelect }: {
  value: string; Icon?: LucideIcon; icon?: ReactNode; label: string; note: string; title?: string; selected: boolean; disabled?: boolean; onSelect: () => void;
}) {
  return (
    <button type="button" role="radio" aria-checked={selected} data-setup-option={value} disabled={disabled} title={title} onClick={onSelect}
      className={cn("flex items-start gap-2.5 rounded-lg px-2.5 py-2 text-left", selected ? "bg-menu-active" : !disabled && "hover:bg-menu-hover", disabled && "cursor-not-allowed opacity-45")}>
      <span className={cn("mt-px flex shrink-0", selected ? "text-accent" : "text-ink-secondary")}>{Icon ? <Icon size={17} aria-hidden="true" /> : icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-[14px] font-medium leading-[19px] text-ink">{label}</span>
        <span className="block text-[13px] leading-[18px] text-ink-secondary">{note}</span>
      </span>
      {selected && <Check size={16} className="mt-px shrink-0 text-accent" aria-hidden="true" />}
    </button>
  );
}

function FooterButton({ onClick, children, ...rest }: { onClick: () => void; children: ReactNode; "data-setup-room"?: boolean; "data-setup-allowlist"?: boolean }) {
  return (
    <button type="button" {...rest} onClick={onClick} className="flex items-center gap-1.5 rounded-md px-1.5 py-1.5 text-[13px] text-ink-secondary hover:bg-menu-hover hover:text-ink">
      {children}
    </button>
  );
}

import { Fragment, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Check, ListChecks, Paperclip, Plus } from "lucide-react";
import { approvalModeFor } from "../../shared/approval-mode";
import {
  approvalModeOptions,
  approvalModeOptionsFor,
  approvalModeSelectionRequiresLocalDesktop,
  shownApprovalMode,
  simpleApprovalName,
} from "@/lib/approval-mode-options";
import { isMakeKind, MODE_COPY, type ComposerMode } from "@/lib/composer-modes";
import { useAdvancedMode } from "@/lib/interface-mode";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { ui } from "@/lib/ui-anchor";
import { MODE_ICON } from "./ComposerModeChip";
import { MODE_UI } from "./composer-mode-ui";
import { useMenuMotion } from "./MenuMotion";
import { nextMenuIndex, SidebarPopoverMenu, type SidebarMenuItem } from "./SidebarPopoverMenu";
import type { ApprovalChoice } from "./thread-approval";
import { SIMPLE_CONTROL } from "./composer-simple";
import { MENU_GUTTER, MENU_HEADING, MENU_ICON, MENU_ITEM_SEPARATOR, MENU_KEYCAP, MENU_SHEET, MENU_TRAILING } from "./menu-recipe";

const check = <Check size={15} className="shrink-0 text-accent" aria-hidden="true" />;

/** The thread's approval level, the same choices the Advanced composer's shield offers: the level shown and its menu.
 * Simple mode names the levels as the bot panel does. */
function approvalMenu(choice: ApprovalChoice, simple: boolean) {
  const trusted = choice.trustedModesAvailable ?? true;
  const mode = shownApprovalMode(choice.driverKind, approvalModeFor({ approvalMode: choice.approvalMode, autoApprove: choice.autoApprove }));
  const all = approvalModeOptions();
  const shown = approvalModeOptionsFor(choice.driverKind).find((option) => option.mode === mode)
    ?? all.find((option) => option.mode === mode)
    ?? all[0];
  const name = (option: typeof shown) => simple ? simpleApprovalName(option.mode, choice.driverKind) : option.label;
  const current = simple ? { ...shown, label: name(shown), chip: name(shown) } : shown;
  const localOnly = approvalModeSelectionRequiresLocalDesktop(mode, trusted);
  return {
    current,
    note: localOnly ? t("approvalMode.customLocalOnlyDot") : choice.busy ? t("approvalMode.whileWorking") : undefined,
    items: [
      ...approvalModeOptionsFor(choice.driverKind, trusted).map((option): SidebarMenuItem => {
        const Icon = option.Icon;
        return {
          key: `approval:${option.mode}`,
          label: name(option),
          note: option.description,
          icon: <Icon size={16} />,
          active: option.mode === mode,
          trailing: option.mode === mode ? check : undefined,
          disabled: localOnly,
          onSelect: () => choice.onSelect(option.mode),
        };
      }),
      ...(choice.onManageCommandAllowlist ? [{
        key: "approval:allowlist",
        separatorBefore: true,
        label: t("commandAllowlist.title"),
        icon: <ListChecks size={16} />,
        onSelect: choice.onManageCommandAllowlist,
      } satisfies SidebarMenuItem] : []),
    ],
  };
}

function approvalItem(name: string, choice: ApprovalChoice, simple: boolean): SidebarMenuItem {
  const { current, note, items } = approvalMenu(choice, simple);
  const CurrentIcon = current.Icon;
  return {
    key: "approval",
    separatorBefore: true,
    label: t("botSettings.simple.beforeActs", { name }),
    subtitle: current.label,
    note,
    icon: <CurrentIcon size={16} />,
    onSelect: () => {},
    submenu: items,
  };
}

export function AttachButton({ onClick, disabled, anchored = true }: { onClick: () => void; disabled?: boolean; anchored?: boolean }) {
  return (
    <button
      type="button"
      data-ui={anchored ? ui("composer.attach") : undefined}
      onClick={onClick}
      disabled={disabled}
      aria-label={t("composer.attach")}
      title={t("composer.attach")}
      className="flex size-8 shrink-0 items-center justify-center rounded-full text-ink-tertiary hover:bg-ink/[0.06] hover:text-ink active:bg-ink/[0.08] disabled:pointer-events-none disabled:opacity-40"
    >
      <Plus size={18} strokeWidth={1.75} absoluteStrokeWidth />
    </button>
  );
}

/** The thread's approval level as a small pill that opens its choices: in the Simple composer while it is not the
 * default, and on the bot panel's Details. */
export function ApprovalChip({ choice, quiet = false }: { choice: ApprovalChoice; quiet?: boolean }) {
  const { current, note, items } = approvalMenu(choice, !useAdvancedMode());
  const CurrentIcon = current.Icon;
  return (
    <SidebarPopoverMenu
      items={items}
      ariaLabel={t("approvalMode.triggerAria", { mode: current.label, provider: choice.providerName })}
      triggerClassName="flex shrink-0 rounded-full"
      triggerTitle={note ? `${current.label} · ${note}` : current.label}
      renderTrigger={({ open }) => (
        <span
          data-approval-chip={current.mode}
          className={cn(
            "flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-[13px] transition-colors",
            open ? "bg-ink/[0.11] text-ink" : quiet ? "text-ink-secondary hover:bg-ink/[0.06] hover:text-ink" : "bg-ink/[0.06] text-ink-secondary hover:bg-ink/[0.11] hover:text-ink",
          )}
        >
          <CurrentIcon size={14} aria-hidden="true" />
          {current.chip}
        </span>
      )}
    />
  );
}

const PLUS_ORDER: readonly ComposerMode[] = ["document", "sheet", "whiteboard", "goal", "learn"];

/**
 * The composer's round +: attach files, something to make with the bot, and how to work on the message. A choice sets the
 * mode of the next message, which the box then shows as a chip. A phone's + is a sheet that also holds the thread's
 * approval level and where the bot works. With attaching the only choice, the + opens the file picker.
 */
export function ComposerPlusMenu({ onAttach, modes = [], mode, onMode, name = "", approval, extraItems = [], circle = false }: {
  onAttach: () => void;
  /** The modes this conversation has, in any order. */
  modes?: readonly ComposerMode[];
  /** The mode that is on. */
  mode?: ComposerMode;
  /** Turns a mode on, or off when it is the one that is on. */
  onMode?: (mode: ComposerMode) => void;
  /** Who the message goes to: the bot or the group chat. */
  name?: string;
  /** Entries a phone composer moves here from its hidden buttons, such as where the bot works. */
  extraItems?: SidebarMenuItem[];
  /** The phone dock: a round button of its own beside the field, not a small chip inside it. */
  circle?: boolean;
  approval?: { name: string; choice: ApprovalChoice };
}) {
  const simple = !useAdvancedMode();
  const shown = PLUS_ORDER.filter((one) => modes.includes(one));
  const heading = (one: ComposerMode) => {
    const group = shown.filter((other) => isMakeKind(other) === isMakeKind(one));
    return group[0] !== one ? undefined : isMakeKind(one) ? t("composer.plus.make", { name }) : t("composer.plus.how");
  };
  const items: SidebarMenuItem[] = [
    { key: "attach", ui: ui("composer.attach"), label: t("composer.attachFiles"), value: circle ? undefined : t("composer.plus.drop"), icon: <Paperclip size={16} />, onSelect: onAttach },
    ...shown.map((one): SidebarMenuItem => {
      const Icon = MODE_ICON[one];
      const title = heading(one);
      return {
        key: one,
        ui: MODE_UI[one],
        label: t(MODE_COPY[one].name),
        note: t(MODE_COPY[one].note, { name }),
        icon: <Icon size={16} />,
        active: mode === one,
        trailing: mode === one ? check : undefined,
        separatorBefore: title !== undefined,
        heading: title,
        onSelect: () => onMode?.(one),
      };
    }),
    ...extraItems.map((item, index) => index === 0 ? { ...item, separatorBefore: true } : item),
    ...(approval ? [{ ...approvalItem(approval.name, approval.choice, simple), separatorBefore: extraItems.length === 0 }] : []),
  ];
  const trigger = (open: boolean) => circle ? (
    <span
      data-composer-plus
      className={cn(
        "flex size-11 items-center justify-center rounded-full bg-composer text-ink ring-1 ring-composer-ring transition-colors",
        // An ink tint, not a fill token: in some skins the control fill is the composer's own colour.
        open ? "bg-ink/[0.12]" : "bg-ink/[0.05] hover:bg-ink/[0.1]",
      )}
    >
      <Plus size={22} aria-hidden="true" />
    </span>
  ) : (
    <span data-composer-plus className={cn("flex items-center justify-center transition-colors", SIMPLE_CONTROL, open && "bg-ink/[0.09] text-ink")}>
      <Plus size={18} strokeWidth={1.75} absoluteStrokeWidth aria-hidden="true" />
    </span>
  );
  if (!circle && items.length === 1) {
    return (
      <button type="button" data-ui={ui("composer.attach")} onClick={onAttach} aria-label={t("composer.attachFiles")} title={t("composer.attachFiles")} className="flex shrink-0 rounded-full">
        {trigger(false)}
      </button>
    );
  }
  if (!circle) return <ComposerMenu items={items} renderTrigger={trigger} />;
  return (
    <SidebarPopoverMenu
      sheet
      items={items}
      ariaLabel={t("common.add")}
      triggerTitle={t("common.add")}
      triggerClassName="flex shrink-0 rounded-full"
      renderTrigger={({ open }) => trigger(open)}
    />
  );
}

/** `text` with `mark` in place of `at`, wherever the language puts it. */
function splitAt(text: string, at: string, mark: ReactNode): ReactNode {
  const [before = "", after = ""] = text.split(at);
  return <>{before.trim() && <span>{before.trim()}</span>}{mark}{after.trim() && <span>{after.trim()}</span>}</>;
}

/** The composer's own + menu: a short list just above the +, in the app's large menu style. Escape or a click
 * elsewhere closes it and hands focus back to the +. */
function ComposerMenu({ items, renderTrigger }: { items: SidebarMenuItem[]; renderTrigger: (open: boolean) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const motion = useMenuMotion(open);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const rows = () => [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    const list = rows();
    const next = nextMenuIndex(event.key, list.indexOf(document.activeElement as HTMLButtonElement), list.length);
    if (next === null) return;
    event.preventDefault();
    list[next]?.focus();
  };
  return (
    <div ref={rootRef} className="relative flex shrink-0" onKeyDown={open ? onKeyDown : undefined}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={t("common.add")}
        title={t("common.add")}
        onClick={(event) => {
          const opening = !open;
          setOpen(opening);
          // A keyboard press lands on the first row, as every menu here does.
          if (opening && event.detail === 0) requestAnimationFrame(() => rows()[0]?.focus());
        }}
        className="flex shrink-0 rounded-full"
      >
        {renderTrigger(open)}
      </button>
      {motion.shown && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu" data-look="menu"
          aria-label={t("common.add")}
          data-composer-menu
          {...motion.exitProps}
          className={cn(MENU_SHEET, "absolute bottom-full start-0 z-40 mb-2 max-h-[min(520px,70vh)] w-[348px] max-w-[calc(100cqi-1rem)] origin-bottom-left gap-0 overflow-y-auto overscroll-contain", motion.className)}
        >
          {items.map((item) => (
            <Fragment key={item.key}>
              {item.separatorBefore && <div role="separator" className={cn(MENU_ITEM_SEPARATOR, "my-1")} />}
              {item.heading && <div className={MENU_HEADING}>{item.heading}</div>}
              <button
                type="button"
                role="menuitem"
                data-menu-key={item.key}
                data-ui={item.ui}
                disabled={item.disabled}
                onClick={() => {
                  close(false);
                  item.onSelect();
                }}
                className="flex min-h-9 w-full shrink-0 items-start gap-2.5 rounded-lg px-2 py-1.5 text-start text-ink transition-colors hover:bg-menu-hover focus-visible:bg-menu-hover focus-visible:outline-none disabled:opacity-50"
              >
                <span className={cn(MENU_GUTTER, "mt-0.5", item.active ? "text-accent" : MENU_ICON)} aria-hidden="true">{item.icon}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14px] leading-5">{item.label}</span>
                  {item.note && <span className="block text-[12px] leading-4 text-ink-secondary">{item.note}</span>}
                </span>
                {item.value && <span className="min-w-0 max-w-[50%] truncate text-[12px] leading-5 text-ink-tertiary">{item.value}</span>}
                {item.trailing && <span className={cn(MENU_TRAILING, "mt-0.5")}>{item.trailing}</span>}
              </button>
            </Fragment>
          ))}
          <div role="separator" className={cn(MENU_ITEM_SEPARATOR, "my-1")} />
          <div className="flex items-center gap-1.5 px-2 py-1 text-[12px] leading-4 text-ink-secondary">
            {splitAt(t("composer.plus.slash"), "{key}", <kbd key="key" className={MENU_KEYCAP}>/</kbd>)}
          </div>
        </div>
      )}
    </div>
  );
}

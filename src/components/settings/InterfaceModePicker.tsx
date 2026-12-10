import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { setInterfaceMode, useInterfaceMode, type InterfaceMode } from "@/lib/interface-mode-core";

export const interfaceModeTitle = () => t("settings.interfaceMode.title");

const MODES: ReadonlyArray<{ mode: InterfaceMode; label: LocaleKey }> = [
  { mode: "simple", label: "settings.interfaceMode.simple" },
  { mode: "advanced", label: "settings.interfaceMode.advanced" },
  { mode: "panel", label: "settings.interfaceMode.panel" },
];

export function InterfaceModePicker({ labelledBy, label, onChange = setInterfaceMode, className }: {
  labelledBy?: string;
  label?: string;
  onChange?: (mode: InterfaceMode) => void;
  className?: string;
}) {
  const current = useInterfaceMode();
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} aria-label={label} data-settings-mode-picker={current}
      className={cn("flex shrink-0 rounded-full bg-ink/[0.06] p-0.5 ring-[0.5px] ring-inset ring-ink/[0.07]", className)}>
      {MODES.map(({ mode, label }) => {
        const on = mode === current;
        return (
          <button key={mode} type="button" role="radio" aria-checked={on} data-settings-mode={mode} tabIndex={on ? 0 : -1} onClick={() => onChange(mode)}
            onKeyDown={(event) => {
              const delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
              if (!delta) return;
              event.preventDefault();
              const next = MODES[(MODES.findIndex((entry) => entry.mode === mode) + delta + MODES.length) % MODES.length]!.mode;
              onChange(next);
              (event.currentTarget.parentElement?.querySelector(`[data-settings-mode="${next}"]`) as HTMLElement | null)?.focus();
            }}
            className={cn("h-7 cursor-pointer whitespace-nowrap rounded-full px-2.5 text-[12px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
              on ? "bg-composer text-ink shadow-[0_1px_2px_rgb(0_0_0/0.12)] ring-[0.5px] ring-ink/10" : "text-ink-secondary hover:text-ink")}>
            {t(label)}
          </button>
        );
      })}
    </div>
  );
}

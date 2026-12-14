import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { ReactNode } from "react";
import { setInterfaceMode, useInterfaceMode, type InterfaceMode } from "@/lib/interface-mode-core";

export const interfaceModeTitle = () => t("settings.interfaceMode.title");

const MODES: readonly InterfaceMode[] = ["simple", "advanced", "panel"];
export const modeName = (mode: InterfaceMode) => t(`settings.interfaceMode.${mode}`);

export function InterfaceModePicker({ labelledBy, label, onChange = setInterfaceMode, className, children }: {
  labelledBy?: string;
  label?: string;
  onChange?: (mode: InterfaceMode) => void;
  className?: string;
  children?: (mode: InterfaceMode, checked: boolean) => ReactNode;
}) {
  const current = useInterfaceMode();
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} aria-label={label} data-settings-mode-picker={current}
      className={cn("grid min-w-0 grid-cols-1 gap-3 @min-[480px]:grid-cols-3", className)}>
      {MODES.map((mode) => {
        const on = mode === current;
        return (
          <button key={mode} type="button" role="radio" aria-checked={on} data-settings-mode={mode} tabIndex={on ? 0 : -1} onClick={() => { if (!on) onChange(mode); }}
            onKeyDown={(event) => {
              const delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
              if (!delta) return;
              event.preventDefault();
              const rtl = event.key.startsWith("Arrow") && ["ArrowRight", "ArrowLeft"].includes(event.key) && getComputedStyle(event.currentTarget).direction === "rtl";
              const next = MODES[(MODES.indexOf(mode) + (rtl ? -delta : delta) + MODES.length) % MODES.length]!;
              onChange(next);
              (event.currentTarget.parentElement?.querySelector(`[data-settings-mode="${next}"]`) as HTMLElement | null)?.focus();
            }}
            className={cn("flex min-w-0 cursor-pointer flex-col gap-2 rounded-xl border p-3 text-start transition-colors motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
              on ? "border-accent bg-accent/10" : "border-(--settings-edge) bg-composer hover:bg-menu-hover")}>
            {children?.(mode, on) ?? modeName(mode)}
          </button>
        );
      })}
    </div>
  );
}

import { useRef, useState } from "react";
import { Check } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { setInterfaceMode, useInterfaceMode, type InterfaceMode } from "@/lib/interface-mode-core";
import { SIMPLE_ONLY } from "@/lib/simple-only";
import { InterfaceModePicker, interfaceModeTitle, modeName } from "./InterfaceModePicker";
import { SettingsChatPreview } from "./SettingsChatPreview";
import { pageLabel } from "./SettingsNav";
import { useSettingsShell } from "./settings-shell";
import { visiblePages } from "./settings-index";

function LayoutPreview({ mode }: { mode: InterfaceMode }) {
  const panel = mode === "panel";
  const start = panel ? 78 : 42;
  return (
    <svg aria-hidden="true" viewBox="0 0 152 84" className="aspect-[152/84] w-full rounded-lg bg-ink/[0.04] text-accent-text">
      <rect x="6" y="6" width="140" height="72" rx="6" className="fill-composer" />
      <rect x="6" y="6" width="34" height="72" rx="5" fill="currentColor" opacity=".11" />
      <rect x="10" y="11" width="26" height="4" rx="2" fill="currentColor" opacity=".5" />
      {[0, 1, 2].map((i) => {
        const tiles = mode === "simple";
        const x = tiles ? 10 + (i % 2) * 14 : 10;
        const y = tiles ? 20 + Math.floor(i / 2) * 20 : 20 + i * 16;
        return <g key={i}>
          <rect x={x} y={y} width={tiles ? 12 : 8} height={tiles ? 12 : 8} rx="3" fill="currentColor" opacity={i ? ".32" : ".9"} />
          <rect x={tiles ? x + 2 : 21} y={tiles ? y + 14 : y + 3} width={tiles ? 8 : 14} height="2" rx="1" className="fill-ink/40" />
        </g>;
      })}
      {panel && <g>
        <rect x="41" y="6" width="34" height="72" className="fill-ink/5" />
        <rect x="44" y="10" width="28" height="11" rx="2" fill="currentColor" opacity=".16" />
        {[0, 1, 2, 3].map((i) => <rect key={i} x="47" y={14 + i * 14} width={i % 2 ? 16 : 21} height="3" rx="1.5" className="fill-ink/40" />)}
      </g>}
      <circle cx={start + 8} cy="15" r="4" fill="currentColor" />
      <rect x={start + 16} y="13" width="22" height="4" rx="2" className="fill-ink/45" />
      <rect x="110" y="28" width="30" height="9" rx="4" fill="currentColor" opacity=".8" />
      <circle cx={start + 8} cy="46" r="3" fill="currentColor" />
      <rect x={start + 15} y="43" width="36" height="3" rx="1.5" className="fill-ink/50" />
      <rect x={start + 15} y="49" width="24" height="2" rx="1" className="fill-ink/25" />
      <rect x={start + 4} y="62" width={136 - start} height="11" rx="5" className="fill-ink/10" />
      <circle cx="133" cy="67.5" r="3.5" fill="currentColor" />
    </svg>
  );
}

export function SettingsView() {
  const { ctx, place } = useSettingsShell();
  const current = useInterfaceMode();
  const [change, setChange] = useState<{ before: InterfaceMode; after: InterfaceMode } | null>(null);
  const section = useRef<HTMLElement>(null);
  if (SIMPLE_ONLY) return null;
  const pages = (mode: InterfaceMode) => visiblePages({ ...ctx, advanced: mode !== "simple" });
  const previous = change?.after === current ? change.before : null;
  const different = previous && ((current === "simple") !== (previous === "simple"))
    ? pages("advanced").filter((page) => !page.when({ ...ctx, advanced: false })).map((page) => pageLabel(page, place, ctx.desktop)) : [];
  const feedback = different.length
    ? t(current === "simple" ? "settings.view.hidden" : "settings.view.shown", { pages: different.join(", ") })
    : t(`settings.view.${current}`);
  const undo = () => {
    if (!previous) return;
    setInterfaceMode(previous);
    setChange(null);
    section.current?.querySelector<HTMLButtonElement>(`[data-settings-mode="${previous}"]`)?.focus({ preventScroll: true });
  };

  return (
    <section className="@container flex min-w-0 flex-col gap-3" data-settings-block="view" ref={section} aria-labelledby="settings-view">
      <h3 id="settings-view" className="px-4 text-[13px] font-semibold leading-[18px]">{interfaceModeTitle()}</h3>
      <InterfaceModePicker labelledBy="settings-view" onChange={(after) => {
        setChange({ before: current, after });
        setInterfaceMode(after);
      }}>
        {(mode, checked) => <>
          <span className="grid w-full min-w-0 grid-cols-[32%_1fr] items-center gap-x-3 gap-y-1 @min-[480px]:flex @min-[480px]:flex-1 @min-[480px]:flex-col @min-[480px]:items-stretch @min-[480px]:gap-2">
            <span className="row-span-3"><LayoutPreview mode={mode} /></span>
            <span className="flex min-w-0 items-center justify-between gap-1 text-[14px] font-semibold leading-5">
              <span className="min-w-0 [overflow-wrap:anywhere]">{modeName(mode)}</span>
              <span aria-hidden="true" className={cn("grid size-4 shrink-0 place-items-center rounded-full border", checked ? "border-accent bg-accent text-on-accent" : "border-ink/35")}>
                {checked && <Check size={12} strokeWidth={2.5} />}
              </span>
            </span>
            <span className="text-[12px] leading-4 text-ink-secondary [overflow-wrap:anywhere]">{t(`settings.view.${mode}`)}</span>
            <span className="mt-auto text-[12px] leading-4 text-accent-text">{t("settings.view.count", { count: pages(mode).length })}</span>
          </span>
        </>}
      </InterfaceModePicker>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-[1_1_200px] text-[12px] leading-4 text-ink-secondary" role="status" aria-atomic="true">
          {previous ? <>{modeName(current)} · {feedback}{" "}<button type="button" className="cursor-pointer font-medium text-accent-text hover:underline" onClick={undo}>{t("common.undo")}</button></>
            : t("settings.view.local")}
        </div>
        <SettingsChatPreview />
      </div>
    </section>
  );
}

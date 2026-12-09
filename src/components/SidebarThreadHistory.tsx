import { ArrowLeft, ArrowRight } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { ThreadHistoryControls } from "@/hooks/use-thread-location";

export type { ThreadHistoryControls };

export function SidebarThreadHistory({ controls, compact, onNavigate }: {
  controls: ThreadHistoryControls;
  compact: boolean;
  onNavigate?: () => void;
}) {
  const button = "flex size-9 shrink-0 items-center justify-center rounded-lg text-ink-secondary enabled:hover:bg-raised enabled:hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-40";
  return (
    <div data-thread-history className={cn("flex items-center gap-1 px-3 pb-1", compact && "flex-col px-0")}>
      <button type="button" className={button} aria-label={t("sidebar.historyBack")} title={t("sidebar.historyBack")} disabled={!controls.canGoBack} onClick={() => { controls.back(); onNavigate?.(); }}>
        <ArrowLeft size={18} aria-hidden="true" className="rtl:rotate-180" />
      </button>
      <button type="button" className={button} aria-label={t("sidebar.historyForward")} title={t("sidebar.historyForward")} disabled={!controls.canGoForward} onClick={() => { controls.forward(); onNavigate?.(); }}>
        <ArrowRight size={18} aria-hidden="true" className="rtl:rotate-180" />
      </button>
    </div>
  );
}

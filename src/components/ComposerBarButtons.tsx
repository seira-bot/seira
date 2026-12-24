import { Mic, Square } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { ui } from "@/lib/ui-anchor";
import { BAR_PILL, SIMPLE_CONTROL } from "./composer-simple";

/** Stop sits at the end of the bar for as long as the bot works, whatever is in the field: it never trades places with
 * Send. On a phone it is a 44 px pill in the row above the field. */
export function ComposerStopButton({ name, onStop, touch = false }: { name: string; onStop: () => void; touch?: boolean }) {
  return (
    <button
      type="button"
      onClick={onStop}
      aria-label={t("composer.stop.name", { name })}
      title={t("composer.stop.name", { name })}
      data-composer-stop
      data-ui={ui("composer.stop")}
      className={cn(BAR_PILL, touch ? "h-11 px-4 text-[15px]" : "h-8 px-3 text-[13px]")}
    >
      <Square size={touch ? 12 : 10} aria-hidden="true" className="fill-current" />
      {t("chat.stop")}
    </button>
  );
}

export function ComposerMicButton({ recording, onToggle, simple }: { recording: boolean; onToggle: () => void; simple: boolean }) {
  return (
    <button
      onClick={onToggle}
      aria-label={recording ? t("composer.dictation.stop") : t("composer.dictation.start")}
      className={cn("flex size-8 shrink-0 items-center justify-center rounded-full", recording ? "animate-pulse bg-danger/20 text-danger" : simple ? SIMPLE_CONTROL : "text-ink-secondary hover:bg-raised hover:text-ink")}
      title={recording ? t("composer.dictation.stopHint") : t("composer.dictation.hint")}
    >
      <Mic size={16} strokeWidth={1.75} absoluteStrokeWidth className="[&_rect]:fill-current" />
    </button>
  );
}

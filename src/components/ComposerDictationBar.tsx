import { useEffect, useRef, useState } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

const BARS = [5, 9, 14, 8, 12, 16, 10, 6, 13, 16, 9, 12, 7, 14, 8, 5];

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/** The bar while the microphone listens: Cancel puts back the text from before, Done keeps the words. */
export function ComposerDictationBar({ onCancel, onDone, touch = false }: { onCancel: () => void; onDone: () => void; touch?: boolean }) {
  const [seconds, setSeconds] = useState(0);
  // The microphone button that had the focus is gone: Done takes it, so Esc and Enter still work.
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => done.current?.focus({ preventScroll: true }), []);
  useEffect(() => {
    const started = Date.now();
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 500);
    return () => window.clearInterval(timer);
  }, []);
  const size = touch ? "h-10 px-4 text-[15px]" : "h-8 px-3.5 text-[13px]";
  return (
    <div data-composer-dictation onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onDone(); } }} className="flex min-w-0 flex-1 items-center gap-2.5">
      <button type="button" onClick={onCancel} className={cn("shrink-0 rounded-full font-medium text-ink-secondary hover:bg-ink/[0.06] hover:text-ink", size, "-ms-1")}>
        {t("common.cancel")}
      </button>
      <span className="min-w-0 flex-1" />
      <span role="status" className="sr-only">{t("composer.placeholder.listening")}</span>
      <span aria-hidden="true" className="flex h-4 min-w-0 shrink items-center gap-0.5 overflow-hidden text-danger">
        {BARS.map((height, index) => (
          <span key={index} className="dictation-bar w-0.5 shrink-0 rounded-full bg-current" style={{ height, animationDelay: `${(index * 137) % 900}ms` }} />
        ))}
      </span>
      <span aria-hidden="true" className="shrink-0 text-[13px] tabular-nums text-ink-secondary">{clock(seconds)}</span>
      <button ref={done} type="button" onClick={onDone} title={t("composer.dictation.stopHint")} className={cn("shrink-0 rounded-full bg-ink font-medium text-app hover:opacity-90", size)}>
        {t("common.done")}
      </button>
    </div>
  );
}

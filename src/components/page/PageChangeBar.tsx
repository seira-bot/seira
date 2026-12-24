import { ArrowDown, ArrowUp } from "lucide-react";
import { useRef, type RefObject } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useStoreSelector } from "@/state/store-select";
import { BotAvatar } from "../Avatar";
import type { PageChanges } from "./use-page-changes";

/** What a bot just changed on the open page: how much, a way to each marked place, and Keep or Undo. The places are the
 * elements with data-changed in `body`, or what `onStep` goes to, for a page that draws only a part of itself. The bar lies over the
 * foot of the page, and goes once the person chose. */
export function PageChangeBar({ changes, body, onStep, canUndo, className }: { changes: PageChanges; body?: RefObject<HTMLElement | null>; onStep?: (by: 1 | -1) => void; canUndo: boolean; className?: string }) {
  const bot = useStoreSelector((state) => state.bots.find((one) => one.id === changes.botId));
  const at = useRef(-1);
  const asks = changes.changes.length > 0;
  if (!asks && !changes.stayed) return null;
  const step = (by: 1 | -1) => {
    if (onStep) return onStep(by);
    const marks = [...(body?.current?.querySelectorAll<HTMLElement>("[data-changed]") ?? [])];
    if (!marks.length) return;
    at.current = at.current < 0 ? (by === 1 ? 0 : marks.length - 1) : (at.current + by + marks.length) % marks.length;
    marks[at.current]!.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  };
  const name = bot?.name ?? t("whiteboard.someBot");
  return (
    <div className={cn("pointer-events-none absolute inset-x-0 bottom-4 z-[5] flex justify-center px-3", className)}>
      <div role="group" aria-label={t("page.change.label", { bot: name })} data-page-changes className="pointer-events-auto flex max-w-full flex-wrap items-center gap-2 rounded-2xl border border-hairline/60 bg-panel p-1.5 ps-3 shadow-lg">
        {bot && <BotAvatar bot={bot} size={20} />}
        <span role="status" className={cn("min-w-0 text-[13px] leading-5", changes.failed ? "text-danger" : "text-ink")}>
          {changes.failed ? t("page.change.undoFailed") : !asks ? t("page.change.stayed", { bot: name }) : t(changes.places === 1 ? "page.change.one" : "page.change.many", { bot: name, count: changes.places })}
        </span>
        {asks && (body || onStep) && <span className="flex items-center">
          <button type="button" aria-label={t("page.change.previous")} title={t("page.change.previous")} onClick={() => step(-1)} className="ui-icon-button"><ArrowUp size={16} aria-hidden /></button>
          <button type="button" aria-label={t("page.change.next")} title={t("page.change.next")} onClick={() => step(1)} className="ui-icon-button"><ArrowDown size={16} aria-hidden /></button>
        </span>}
        {canUndo && changes.undo && <button type="button" disabled={changes.busy} onClick={changes.undo} className="ui-button ui-button-sm">{t("page.undo")}</button>}
        <button type="button" disabled={changes.busy} onClick={changes.keep} className="ui-button ui-button-primary ui-button-sm">{t(asks ? "page.change.keep" : "common.ok")}</button>
      </div>
    </div>
  );
}

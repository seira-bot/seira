import { useCallback, useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { ArrowLeft, ArrowRight, CalendarDays, CircleHelp, Clock, Lightbulb, Mail, Repeat, TriangleAlert, Undo2, X, type LucideIcon } from "lucide-react";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";
import { formatTime } from "@/lib/clock-time";
import { intlLocale, t } from "@/lib/i18n";
import { usePageOpener } from "@/lib/page-open";
import { prefersReducedMotion } from "@/lib/power";
import { useShowThreads } from "@/lib/thread-preferences";
import { existingThreadTarget } from "@/lib/thread-target";
import { useStore } from "@/state/store";
import { openThread } from "@/state/thread-navigation";
import { SeiraCharacter } from "../seira-character/SeiraCharacter";
import type { BriefingCard, BriefingCardKind, BriefingView } from "../../../shared/briefing";
import { loadBriefing, sendCardAction } from "./briefing-api";
import { closeBriefingDeck, useBriefingDeckOpen } from "./briefing-deck-state";
import { cardsWith, cardsWithout, dragChoice, dragHint, dragTilt, formatDeckDay, keyChoice, mainPlan, UNDO_WINDOW_MS, type DeckChoice } from "./briefing-deck";

const KIND_ICON: Record<BriefingCardKind, LucideIcon> = {
  email: Mail, meeting: CalendarDays, routine: Repeat, trouble: TriangleAlert, question: CircleHelp, suggestion: Lightbulb,
};

type Load = { status: "loading" } | { status: "error" } | { status: "ready"; view: BriefingView };
interface Undo { card: BriefingCard; action: "skip" | "later" }

/** Mounted once in the app; the Review button of the brief card opens it. */
export function BriefingDeckHost() {
  return useBriefingDeckOpen() ? <BriefingDeck /> : null;
}

function BriefingDeck() {
  const { state, dispatch } = useStore();
  const showThreads = useShowThreads();
  const openPage = usePageOpener();
  const titleId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [cards, setCards] = useState<BriefingCard[]>([]);
  const [undo, setUndo] = useState<Undo | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const undoTimer = useRef<number>(undefined);
  const mounted = useRef(true);
  const refocus = useRef(false);
  const latest = useRef({ state, dispatch, showThreads });
  latest.current = { state, dispatch, showThreads };
  useModalDialog(dialog, closeBriefingDeck);

  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    dialog.current?.focus();
  });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      window.clearTimeout(undoTimer.current);
    };
  }, []);

  useEffect(() => {
    let live = true;
    setLoad({ status: "loading" });
    loadBriefing().then((view) => {
      if (!live) return;
      setCards(view.cards);
      setLoad({ status: "ready", view });
    }, () => live && setLoad({ status: "error" }));
    return () => { live = false; };
  }, [attempt]);

  const goThread = useCallback((target: { botId: string; threadId: string }) => {
    const { state: current, dispatch: send, showThreads: threads } = latest.current;
    const found = existingThreadTarget(target, current);
    if (found) openThread(send, found, current, threads);
    else if (current.bots.some((bot) => bot.id === target.botId)) send({ type: "select", id: target.botId });
    closeBriefingDeck();
  }, []);

  const offerUndo = (next: Undo) => {
    window.clearTimeout(undoTimer.current);
    setUndo(next);
    undoTimer.current = window.setTimeout(() => mounted.current && setUndo(null), UNDO_WINDOW_MS);
  };

  const decide = async (choice: DeckChoice) => {
    const card = cards[0];
    if (!card || busy) return;
    setFailed(false);
    if (choice === "main") {
      const plan = mainPlan(card);
      if (plan.kind === "none") return;
      if (plan.kind === "thread") return goThread(plan);
      if (plan.kind === "url") {
        openPage(plan.url);
        refocus.current = true;
        setCards((current) => cardsWithout(current, card.id));
        return;
      }
      setBusy(true);
      try {
        const answer = await sendCardAction(card.id, "accept");
        if (!mounted.current) return;
        if (!answer.ok) throw new Error("refused");
        refocus.current = true;
        setCards((current) => cardsWithout(current, card.id));
        if (answer.open) goThread(answer.open);
      } catch {
        if (mounted.current) setFailed(true);
      } finally {
        if (mounted.current) setBusy(false);
      }
      return;
    }
    const action = choice;
    refocus.current = true;
    setCards((current) => cardsWithout(current, card.id));
    offerUndo({ card, action });
    try {
      await sendCardAction(card.id, action);
    } catch {
      if (!mounted.current) return;
      setCards((current) => cardsWith(current, card, 0));
      setUndo(null);
      setFailed(true);
    }
  };

  const undoLast = async () => {
    if (!undo || busy) return;
    const { card } = undo;
    window.clearTimeout(undoTimer.current);
    refocus.current = true;
    setUndo(null);
    setCards((current) => cardsWith(current, card, 0));
    try {
      await sendCardAction(card.id, "undo");
    } catch {
      if (!mounted.current) return;
      setCards((current) => cardsWithout(current, card.id));
      setFailed(true);
    }
  };

  const view = load.status === "ready" ? load.view : null;
  const card = cards[0];
  const total = view?.cards.length ?? 0;
  return (
    <div className="ui-scrim ui-scrim-light fixed inset-0 z-50 flex items-center justify-center p-4 motion-reduce:animate-none"
      onMouseDown={(event) => { if (event.target === event.currentTarget) closeBriefingDeck(); }}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} data-briefing-deck=""
        onKeyDown={(event) => {
          const choice = keyChoice(event.nativeEvent);
          if (!choice) return;
          event.preventDefault();
          void decide(choice);
        }}
        className="ui-modal relative flex max-h-full w-[min(440px,calc(100vw-32px))] flex-col gap-3 overflow-y-auto px-5 pb-5 pt-5 text-ink outline-none animate-pop-in motion-reduce:animate-none">
        <header className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="truncate text-[20px] font-semibold leading-7 tracking-[-0.01em]">{t("briefing.title")}</h2>
            {view && <p className="text-[12px] leading-4 text-ink-tertiary">{formatDeckDay(view.day, intlLocale())}</p>}
          </div>
          <button type="button" onClick={closeBriefingDeck} aria-label={t("common.close")} className="ui-icon-button -me-2 -mt-1 shrink-0"><X size={16} aria-hidden="true" /></button>
        </header>
        {load.status === "loading" && <p className="py-8 text-center text-[13px] text-ink-secondary">{t("briefing.loading")}</p>}
        {load.status === "error" && (
          <div role="alert" className="flex flex-col items-center gap-3 py-6 text-center text-[13px] text-ink-secondary">
            <p>{t("briefing.loadFailed")}</p>
            <button type="button" onClick={() => setAttempt((count) => count + 1)} className="ui-button ui-button-md ui-button-pill touch:min-h-10">{t("common.tryAgain")}</button>
          </div>
        )}
        {view && view.summary.length > 0 && (
          <ul data-briefing-summary="" className="flex flex-col gap-0.5 text-[12px] leading-4 text-ink-secondary">
            {view.summary.slice(0, 5).map((line, index) => <li key={index} dir="auto">{line}</li>)}
          </ul>
        )}
        {view && card && <DeckCard key={card.id} card={card} position={total - cards.length + 1} total={total} onChoose={(choice) => void decide(choice)} />}
        {view && card && (
          <div className="flex items-center justify-center gap-2">
            <button type="button" data-deck-skip="" aria-keyshortcuts="ArrowLeft" onClick={() => void decide("skip")} className="ui-button ui-button-md ui-button-pill touch:min-h-10">
              <ArrowLeft size={14} aria-hidden="true" className="rtl:-scale-x-100" />{t("briefing.skip")}
            </button>
            <button type="button" data-deck-later="" aria-keyshortcuts="ArrowDown" onClick={() => void decide("later")} className="ui-button ui-button-md ui-button-pill touch:min-h-10">
              <Clock size={14} aria-hidden="true" />{t("briefing.later")}
            </button>
            {mainPlan(card).kind !== "none" && (
              <button type="button" data-deck-main="" aria-keyshortcuts="ArrowRight" disabled={busy} onClick={() => void decide("main")} className="ui-button ui-button-md ui-button-pill ui-button-primary touch:min-h-10">
                <span dir="auto" className="truncate">{mainLabel(card)}</span><ArrowRight size={14} aria-hidden="true" className="rtl:-scale-x-100" />
              </button>
            )}
          </div>
        )}
        {view && !card && (
          <div data-deck-done="" className="flex flex-col items-center gap-3 py-4 text-center">
            <SeiraCharacter state="happy" size={96} />
            <p className="text-[13px] font-medium leading-[18px]">{t("briefing.caughtUp")}</p>
            {view.home && <button type="button" onClick={() => goThread(view.home!)} className="ui-button ui-button-md ui-button-pill ui-button-primary touch:min-h-10">{t("briefing.openBrief")}</button>}
          </div>
        )}
        {failed && <p role="alert" className="text-center text-[12px] leading-4 text-danger">{t("briefing.actionFailed")}</p>}
        <div role="status" aria-live="polite" className="min-h-7 text-[12px] leading-4 text-ink-secondary">
          {undo && (
            <div data-deck-undo="" className="flex items-center justify-center gap-2">
              <span>{undo.action === "skip" ? t("briefing.skipped") : t("briefing.deferred")}</span>
              <button type="button" onClick={() => void undoLast()} className="ui-button ui-button-sm ui-button-pill touch:min-h-10"><Undo2 size={14} aria-hidden="true" />{t("briefing.undo")}</button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

const mainLabel = (card: BriefingCard): string => (card.swipe === "act" && card.accept ? card.accept : t("briefing.open"));

function DeckCard({ card, position, total, onChoose }: { card: BriefingCard; position: number; total: number; onChoose: (choice: DeckChoice) => void }) {
  const reduced = prefersReducedMotion();
  const [dx, setDx] = useState<number | null>(null);
  const start = useRef<{ x: number; width: number } | null>(null);
  const Icon = KIND_ICON[card.kind];
  const width = start.current?.width ?? 0;
  const hint = dx === null ? null : dragHint(dx, width);
  const finish = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = start.current;
    if (!drag) return;
    start.current = null;
    setDx(null);
    const choice = dragChoice(event.clientX - drag.x, drag.width);
    if (choice) onChoose(choice);
  };
  return (
    <article
      aria-label={card.title}
      data-deck-card=""
      data-deck-motion={reduced ? "none" : "on"}
      onPointerDown={(event) => {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        start.current = { x: event.clientX, width: event.currentTarget.getBoundingClientRect().width };
        setDx(0);
        try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch { /* a pointer that already ended */ }
      }}
      onPointerMove={(event) => { if (start.current) setDx(event.clientX - start.current.x); }}
      onPointerUp={finish}
      onPointerCancel={() => { start.current = null; setDx(null); }}
      style={{
        touchAction: "pan-y",
        transform: dx ? `translateX(${dx}px) rotate(${dragTilt(dx, width)}deg)` : undefined,
        transition: reduced || dx !== null ? "none" : "transform 200ms cubic-bezier(0.22, 1, 0.36, 1)",
      }}
      className={cn("relative flex cursor-grab select-none flex-col gap-1 rounded-xl border border-hairline bg-card p-4 active:cursor-grabbing", !reduced && "animate-msg-in motion-reduce:animate-none")}
    >
      {hint && (
        <span aria-hidden="true" data-deck-hint={hint} className="absolute inset-x-0 top-3 mx-auto w-fit max-w-[80%] truncate rounded-full bg-ink/[0.08] px-2.5 py-0.5 text-[12px] leading-4 text-ink">
          {hint === "main" ? mainLabel(card) : t("briefing.skip")}
        </span>
      )}
      <div className="flex items-center gap-2 text-[12px] leading-4 text-ink-tertiary">
        <Icon size={14} aria-hidden="true" />
        {card.at !== undefined && <span className="tabular-nums">{formatTime(card.at)}</span>}
        <span className="ms-auto tabular-nums">{t("briefing.position", { n: position, total })}</span>
      </div>
      <h3 dir="auto" className="mt-1 break-words text-[13px] font-medium leading-[18px] text-ink">{card.title}</h3>
      {card.text && <p dir="auto" className="whitespace-pre-line break-words text-[13px] leading-[18px] text-ink-secondary">{card.text}</p>}
      {card.why && <p dir="auto" className="mt-1 break-words text-[12px] leading-4 text-ink-tertiary">{card.why}</p>}
    </article>
  );
}

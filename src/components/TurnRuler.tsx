import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";

import { cn } from "@/lib/cn";
import { formatTime } from "@/lib/clock-time";
import { t } from "@/lib/i18n";
import { RULER_MIN_TURNS, lensBoost, rulerLayout, rulerTurns, rulerView, type RulerSpeaker, type RulerTurn, type RulerView } from "@/lib/turn-ruler";
import type { Message } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";

/** Width of the ruler's column, and the room it needs beside the chat column. */
const RULER_WIDTH = 32;
const RULER_ROOM = RULER_WIDTH + 16;
/** The scroller's own side padding (`px-5`). */
const SCROLLER_PAD = 20;
const NAV_PAD = 8;
const CARD_GAP = 8;
const SCROLLING_MS = 900;

export interface RulerRoom {
  /** The ruler is drawn. */
  shown: boolean;
  /** The chat has no gutter wide enough, so the scroller widens its start padding to `pad`. */
  pad: number | null;
}

function naturalGutter(scroller: HTMLElement, column: HTMLElement): number {
  const width = scroller.clientWidth;
  const max = getComputedStyle(column).maxWidth;
  const maxPx = max.endsWith("px") ? Number.parseFloat(max) : Number.POSITIVE_INFINITY;
  const columnWidth = Math.min(width - SCROLLER_PAD * 2, maxPx);
  return (width - columnWidth) / 2;
}

/** Decides from the chat's width alone, not from the padding it adds, so the decision cannot flip back and forth. */
export function useRulerRoom(
  scrollRef: RefObject<HTMLElement | null>,
  columnRef: RefObject<HTMLElement | null>,
  enabled: boolean,
): RulerRoom {
  const [room, setRoom] = useState<RulerRoom>({ shown: false, pad: null });
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const column = columnRef.current;
    if (!enabled || !scroller || !column) {
      setRoom((current) => (current.shown || current.pad !== null ? { shown: false, pad: null } : current));
      return;
    }
    const apply = () => {
      const gutter = naturalGutter(scroller, column);
      const next: RulerRoom = { shown: scroller.clientWidth >= 480, pad: gutter >= RULER_ROOM ? null : RULER_ROOM };
      setRoom((current) => (current.shown === next.shown && current.pad === next.pad ? current : next));
    };
    apply();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(apply);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [scrollRef, columnRef, enabled]);
  return room;
}

export function rulerEnabled(turnCount: number, narrow: boolean): boolean {
  return !narrow && turnCount >= RULER_MIN_TURNS;
}

/** `speaker` names who answers every turn of a 1:1 chat; without it each turn names the bot its first answer came from. */
export function useTurnRuler(
  messages: readonly Message[],
  scrollRef: RefObject<HTMLElement | null>,
  columnRef: RefObject<HTMLElement | null>,
  { hidden, pinnedMessageId, speaker }: { hidden: boolean; pinnedMessageId?: string | null; speaker?: RulerSpeaker },
): { turns: RulerTurn[]; room: RulerRoom } {
  const speakerName = speaker?.name;
  const speakerColor = speaker?.color;
  const turns = useMemo(
    () => rulerTurns(messages, {
      pinnedMessageId,
      speakerOf: (message) => speakerName !== undefined ? { name: speakerName, color: speakerColor }
        : message.from ? { name: message.from.name, color: message.from.color } : undefined,
    }),
    [messages, pinnedMessageId, speakerName, speakerColor],
  );
  const room = useRulerRoom(scrollRef, columnRef, rulerEnabled(turns.length, hidden));
  return { turns, room };
}

function sameView(a: RulerView | null, b: RulerView | null): boolean {
  return a === b || (Boolean(a && b) && a!.active === b!.active && a!.first === b!.first && a!.last === b!.last);
}

function useRulerView(
  scrollRef: RefObject<HTMLElement | null>,
  turns: readonly RulerTurn[],
  bottomInset: number,
  onScrolling: (scrolling: boolean) => void,
): RulerView | null {
  const [view, setView] = useState<RulerView | null>(null);
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let frame = 0;
    let idle: ReturnType<typeof setTimeout> | null = null;
    const measure = () => {
      frame = 0;
      const box = scroller.getBoundingClientRect();
      const frameEl = scroller.parentElement;
      const glassTop = frameEl ? Number.parseFloat(getComputedStyle(frameEl).getPropertyValue("--glass-top")) || 0 : 0;
      const viewTop = box.top + glassTop;
      const viewHeight = Math.max(1, box.height - glassTop - bottomInset);
      const rows = new Map<string, HTMLElement>();
      for (const row of scroller.querySelectorAll<HTMLElement>("[data-mid]")) if (row.dataset.mid) rows.set(row.dataset.mid, row);
      const tops = turns.map((turn) => {
        const row = rows.get(turn.id);
        const target = (row?.lastElementChild as HTMLElement | null) ?? null;
        return target ? target.getBoundingClientRect().top - viewTop : null;
      });
      const next = rulerView(tops, viewHeight);
      setView((current) => (sameView(current, next) ? current : next));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const onScroll = () => {
      schedule();
      onScrolling(true);
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => onScrolling(false), SCROLLING_MS);
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    observer?.observe(scroller);
    const content = scroller.firstElementChild;
    if (content) observer?.observe(content);
    schedule();
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      observer?.disconnect();
      if (frame) cancelAnimationFrame(frame);
      if (idle) clearTimeout(idle);
    };
  }, [scrollRef, turns, bottomInset, onScrolling]);
  return view;
}

function turnLabel(turn: RulerTurn): string {
  return turn.prompt || (turn.hasAttachments ? t("ruler.attachment") : t("ruler.untitled"));
}

/**
 * One line per turn at the start edge of the chat: point at a line to preview the turn, click it to land there.
 * The line of the turn on screen is bright, and a soft band marks every turn in view.
 */
export function TurnRuler({
  threadId,
  turns,
  busy,
  scrollRef,
  room,
  bottomInset,
  advanced,
  showSpeakers,
}: {
  threadId: string;
  turns: readonly RulerTurn[];
  busy: boolean;
  scrollRef: RefObject<HTMLElement | null>;
  room: RulerRoom;
  bottomInset: number;
  advanced: boolean;
  /** A room: each line carries a dot in the colour of the bot that answered. */
  showSpeakers: boolean;
}) {
  const dispatch = useStoreDispatch();
  const areaRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const [height, setHeight] = useState(0);
  const [pointed, setPointed] = useState<number | null>(null);
  const [focused, setFocused] = useState<number | null>(null);
  const [hovering, setHovering] = useState(false);
  const [scrolling, setScrolling] = useState(false);
  const [cardTop, setCardTop] = useState(0);
  const onScrolling = useCallback((value: boolean) => setScrolling(value), []);
  const view = useRulerView(scrollRef, turns, bottomInset, onScrolling);

  useLayoutEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const apply = () => setHeight(Math.max(0, area.clientHeight - NAV_PAD * 4));
    apply();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(apply);
    observer.observe(area);
    return () => observer.disconnect();
  }, []);

  const layout = useMemo(() => rulerLayout(turns.length, height), [turns.length, height]);
  const tickOf = (turnIndex: number) => Math.floor(turnIndex / layout.perTick);
  const activeTick = view ? tickOf(view.active) : layout.ticks - 1;
  const firstTick = view ? tickOf(view.first) : activeTick;
  const lastTick = view ? tickOf(view.last) : activeTick;
  const previewTick = pointed ?? focused;
  const lensAt = pointed ?? focused;
  const rovingTick = focused ?? Math.max(0, Math.min(activeTick, layout.ticks - 1));
  const lastTurn = turns.length - 1;
  const cardId = `turn-ruler-card-${threadId}`;

  const previewTurn = previewTick != null ? turns[previewTick * layout.perTick] : undefined;
  const previewMore = previewTick != null ? Math.min(layout.perTick, turns.length - previewTick * layout.perTick) - 1 : 0;

  useLayoutEffect(() => {
    if (previewTick == null) return;
    const area = areaRef.current;
    const nav = navRef.current;
    const card = cardRef.current;
    const button = buttons.current[previewTick];
    if (!area || !nav || !card || !button) return;
    const center = nav.offsetTop + button.offsetTop + button.offsetHeight / 2;
    const top = Math.max(0, Math.min(center - card.offsetHeight / 2, area.clientHeight - card.offsetHeight));
    setCardTop(top);
  }, [previewTick, previewTurn, layout.gap]);

  const land = (tick: number) => {
    const turn = turns[tick * layout.perTick];
    if (turn) dispatch({ type: "focusMessage", threadId, messageId: turn.id });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const from = focused ?? rovingTick;
    const to =
      event.key === "ArrowUp" ? from - 1
      : event.key === "ArrowDown" ? from + 1
      : event.key === "Home" ? 0
      : event.key === "End" ? layout.ticks - 1
      : null;
    if (event.key === "Escape") {
      buttons.current[from]?.blur();
      return;
    }
    if (to == null) return;
    event.preventDefault();
    event.stopPropagation();
    const next = Math.max(0, Math.min(layout.ticks - 1, to));
    buttons.current[next]?.focus();
  };

  if (!room.shown) return null;
  const quiet = !advanced && !hovering && focused == null && !scrolling;
  const left = room.pad == null ? undefined : Math.max(4, room.pad - RULER_WIDTH - NAV_PAD);

  return (
    <div
      ref={areaRef}
      data-turn-ruler=""
      className="pointer-events-none absolute z-[3] flex items-center"
      style={{
        top: `calc(var(--glass-top, 0px) + ${NAV_PAD}px)`,
        bottom: bottomInset + NAV_PAD,
        ...(left == null ? { left: `max(${NAV_PAD}px, calc((100% - min(100% - ${SCROLLER_PAD * 2}px, var(--chat-column-max))) / 2 - ${RULER_WIDTH + 12}px))` } : { left }),
        width: RULER_WIDTH,
      }}
    >
      {layout.ticks > 0 && <nav
        ref={navRef}
        aria-label={t("ruler.aria")}
        onMouseEnter={() => setHovering(true)}
        onMouseLeave={() => { setHovering(false); setPointed(null); }}
        onKeyDown={onKeyDown}
        className={cn(
          "pointer-events-auto relative flex w-full flex-col py-2 transition-opacity duration-200 motion-reduce:transition-none",
          quiet ? "opacity-50 touch:opacity-100" : "opacity-100",
        )}
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -left-1 w-[calc(100%+8px)] rounded-md bg-ink/[0.06] transition-[top,height] duration-300 ease-out motion-reduce:transition-none"
          style={{ top: NAV_PAD + firstTick * layout.gap, height: (lastTick - firstTick + 1) * layout.gap }}
        />
        {Array.from({ length: layout.ticks }, (_, tick) => {
          const turn = turns[tick * layout.perTick]!;
          const last = Math.min(lastTurn, (tick + 1) * layout.perTick - 1);
          const failed = turns.slice(tick * layout.perTick, last + 1).some((item) => item.failed);
          const running = busy && last === lastTurn;
          const pinned = advanced && turns.slice(tick * layout.perTick, last + 1).some((item) => item.pinned);
          const active = tick === activeTick;
          const lit = active || tick === lensAt;
          const distance = lensAt == null ? Number.POSITIVE_INFINITY : Math.abs(tick - lensAt);
          const width = 6 + turn.weight * 2 + lensBoost(distance) + (active ? 4 : 0);
          const dot = showSpeakers && advanced ? turn.speaker?.color : undefined;
          return (
            <button
              key={turn.id}
              ref={(element) => { buttons.current[tick] = element; }}
              type="button"
              data-turn-tick={turn.id}
              data-state={failed ? "failed" : running ? "running" : active ? "active" : undefined}
              tabIndex={tick === rovingTick ? 0 : -1}
              aria-current={active ? "location" : undefined}
              aria-label={`${t("ruler.turn", { n: tick * layout.perTick + 1, total: turns.length })}: ${turnLabel(turn)}`}
              aria-describedby={previewTick === tick ? cardId : undefined}
              onMouseEnter={() => setPointed(tick)}
              onFocus={() => setFocused(tick)}
              onBlur={() => setFocused((current) => (current === tick ? null : current))}
              onClick={() => land(tick)}
              className="relative flex w-full shrink-0 cursor-pointer items-center gap-1 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-focus"
              style={{ height: layout.gap }}
            >
              {dot && <span aria-hidden="true" className="size-1 shrink-0 rounded-full" style={{ background: `var(--identity-${dot})` }} />}
              <span
                aria-hidden="true"
                className={cn(
                  "block shrink-0 rounded-full transition-[width,background-color] duration-200 ease-out motion-reduce:transition-none",
                  lit ? "h-[3px]" : "h-[2px]",
                  failed ? "bg-danger" : running ? "bg-accent animate-pulse motion-reduce:animate-none" : lit ? "bg-ink" : "bg-ink/35",
                )}
                style={{ width: Math.min(width, RULER_WIDTH - (dot ? 8 : 0) - (pinned ? 8 : 0)) }}
              />
              {pinned && <span aria-hidden="true" className="size-1 shrink-0 rounded-full ring-1 ring-accent" />}
            </button>
          );
        })}
      </nav>}
      {previewTurn && (
        <div
          ref={cardRef}
          id={cardId}
          role="tooltip"
          data-turn-ruler-card=""
          className="pointer-events-none absolute flex w-[min(320px,calc(100vw-96px))] animate-fade-in flex-col gap-1.5 rounded-xl bg-menu px-3.5 py-3 shadow-lg ring-1 ring-hairline transition-[top] duration-150 ease-out motion-reduce:animate-none motion-reduce:transition-none"
          style={{ left: RULER_WIDTH + CARD_GAP, top: cardTop }}
        >
          {advanced && (
            <div className="flex min-w-0 items-center gap-1.5 text-[12px] leading-4 text-ink-tertiary">
              {previewTurn.speaker?.color && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full" style={{ background: `var(--identity-${previewTurn.speaker.color})` }} />}
              {previewTurn.speaker && <span className="truncate font-medium text-ink-secondary">{previewTurn.speaker.name}</span>}
              <span className="shrink-0 tabular-nums">{formatTime(previewTurn.at)}</span>
              <span className="ml-auto shrink-0 tabular-nums">{t("ruler.position", { n: (previewTick ?? 0) * layout.perTick + 1, total: turns.length })}</span>
            </div>
          )}
          <div className="truncate text-[13px] font-medium leading-[18px] text-ink">{turnLabel(previewTurn)}</div>
          {previewTurn.answer ? (
            <div className="line-clamp-2 text-[13px] leading-[18px] text-ink-secondary">{previewTurn.answer}</div>
          ) : (
            <div className="text-[13px] leading-[18px] text-ink-tertiary">{t(busy && previewTick === layout.ticks - 1 ? "ruler.working" : "ruler.noAnswer")}</div>
          )}
          {previewTurn.failed && <div className="text-[12px] leading-4 text-danger">{t("ruler.failed")}</div>}
          {previewMore > 0 && <div className="text-[12px] leading-4 text-ink-tertiary">{t("ruler.more", { count: previewMore })}</div>}
        </div>
      )}
    </div>
  );
}

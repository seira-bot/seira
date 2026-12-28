import { Plus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { usePageRequest } from "@/lib/page-requests";

import type { BoardCard } from "../../../shared/board";
import { clearBoardCardRequest, useBoardCardRequest } from "@/lib/board-focus";
import { t } from "@/lib/i18n";
import { ui } from "@/lib/ui-anchor";
import { useMediaQuery } from "@/lib/use-media-query";
import { loadBoard, setBoardFilter, useBoardFilter, useBoardView } from "@/state/board";
import { useNeedsYou } from "@/state/needs-you";
import { useStore } from "@/state/store";
import { useTodos } from "@/state/todos";
import { SeiraCharacter } from "../seira-character";
import type { TodoFieldValues } from "../todo/TodoFields";
import { useSheetHistory } from "../panel/phone-sheet";
import { TOOL_PAGE_TITLE, ToolPage, ToolPageActions, ToolPageHeader } from "../ToolPageShell";
import { Segmented } from "../bot-panel/rows";
import { BoardColumn } from "./BoardColumn";
import { BoardCardButton } from "./BoardCardButton";
import { BoardList } from "./BoardList";
import { BoardPanel } from "./BoardPanel";
import { BotMenu } from "./BotMenu";
import { ComingUpStrip } from "./ComingUpStrip";
import { ByBotView } from "./ByBotView";
import { GoalCard } from "./GoalCard";
import { GoalLink, GoalScreen } from "./GoalScreen";
import { NewTodoForm, type TodoSendStatus } from "./NewTodoForm";
import { chiefFirst, defaultTodoBotId, isNewTodoKey, readLastTodoBot } from "./new-todo-bot";
import { PickerMenu } from "./PickerMenu";
import { TodoBotMenu } from "./TodoBotMenu";
import { TodoPanel } from "./TodoPanel";
import { COLUMNS, allDone, cardsIn, closerName, doneTodayIn, isOpenTodo, isTodoCard, looseCards, underGoals, visibleCards } from "./board-model";
import { readBoardViewMode, writeBoardViewMode, type BoardViewMode } from "./board-view-mode";
import { moveTodoCard } from "./todo-actions";
import { todoLine, todoMap } from "./todo-line";
import { waitLine } from "./wait-line";
import { useBoardActions } from "./use-board-actions";

export const BOARD_NARROW = "(max-width: 760px)";

interface NewTodo { title: string; botId: string | null }

function BackStep({ level, onBack }: { level: number; onBack: () => void }) {
  useSheetHistory(onBack, level);
  return null;
}

export function BoardPage() {
  const { state, dispatch } = useStore();
  const board = useBoardView();
  const needs = useNeedsYou(board.cards);
  const filter = useBoardFilter();
  const todoState = useTodos();
  const request = useBoardCardRequest();
  const narrow = useMediaQuery(BOARD_NARROW);
  const actions = useBoardActions();
  const [adding, setAdding] = useState<NewTodo | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [goalId, setGoalId] = useState<string | null>(null);
  const [mode, setMode] = useState<BoardViewMode>(readBoardViewMode);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const opener = useRef<HTMLElement | null>(null);
  const newTodo = useRef<HTMLButtonElement>(null);
  const asked = useRef<string | null>(null);
  const [todoStatus, setTodoStatus] = useState<TodoSendStatus>("typing");
  /** Counts the new-todo forms, so that a late answer for one does not touch the next. */
  const todoForm = useRef(0);
  const typedTodo = useRef<TodoFieldValues | null>(null);
  const focusTodoForm = useRef(false);
  const goalBack = useRef<HTMLButtonElement>(null);
  const listScroll = useRef(0);
  const goalScroll = useRef(0);

  const bots = useMemo(() => state.bots.filter((bot) => !bot.hidden), [state.bots]);
  const menuBots = useMemo(() => chiefFirst(bots), [bots]);
  const todos = useMemo(() => todoMap(todoState.todos), [todoState.todos]);
  const cards = useMemo(() => visibleCards(board.cards, filter), [board.cards, filter]);
  const loose = useMemo(() => looseCards(board.cards, filter), [board.cards, filter]);
  const { top, parts } = useMemo(() => underGoals(cards), [cards]);
  const open = openId ? cards.find((card) => card.id === openId) : undefined;
  const goal = goalId && narrow && mode === "columns" ? top.find((card) => card.id === goalId) : undefined;
  const filterBot = filter ? bots.find((bot) => bot.id === filter) : undefined;
  const botOf = (card: BoardCard) => state.bots.find((bot) => bot.id === card.botId);
  const picker = todoState.picker && bots.some((bot) => bot.id === todoState.picker) ? todoState.picker : null;
  const mustChoose = todoState.choosesBot === "you";
  const lineCtx = { bots, picker, todos };

  useEffect(() => { if (openId && !open && board.loaded) setOpenId(null); }, [openId, open, board.loaded]);
  useEffect(() => {
    if (!goalId || goal || !board.loaded) return;
    setGoalId(null);
    focusLost("", goalId);
  }, [goalId, goal, board.loaded]);
  useEffect(() => { if (goal?.id) goalBack.current?.focus({ preventScroll: true }); }, [goal?.id]);
  useEffect(() => {
    if (!request || !board.loaded) return;
    const wanted = board.cards.find((card) => card.id === request);
    if (!wanted) {
      if (asked.current !== request) { asked.current = request; void loadBoard({ background: true }); } else { asked.current = null; clearBoardCardRequest(); }
      return;
    }
    asked.current = null;
    if (filter && !visibleCards(board.cards, filter).includes(wanted)) setBoardFilter(null);
    setOpenId(wanted.id);
    setGoalId((shown) => (shown === wanted.parentCardId ? shown : null));
    clearBoardCardRequest();
  }, [request, board.loaded, board.cards, filter]);
  useEffect(() => {
    if (!actions.stopped) return;
    const timer = window.setTimeout(actions.clearStopped, 4000);
    return () => window.clearTimeout(timer);
  }, [actions.stopped, actions.clearStopped]);
  useEffect(() => {
    if (!actions.moved) return;
    const timer = window.setTimeout(actions.clearMoved, 4000);
    return () => window.clearTimeout(timer);
  }, [actions.moved, actions.clearMoved]);

  const openCard = (card: BoardCard) => { opener.current = document.activeElement as HTMLElement | null; setOpenId(card.id); };
  /** When the control that had the focus is gone, the focus goes to the card, else to its goal, else to New todo. */
  const focusLost = (cardId: string, goal: string | undefined) => requestAnimationFrame(() => {
    if (document.activeElement !== document.body) return;
    const find = (selector: string) => document.querySelector<HTMLElement>(selector);
    (find(`[data-board-card="${CSS.escape(cardId)}"]`) ?? (goal ? find(`[data-board-goal="${CSS.escape(goal)}"] button`) : null) ?? newTodo.current)?.focus();
  });
  const closePanel = () => {
    setOpenId(null);
    opener.current?.focus();
    focusLost(openId ?? "", open?.parentCardId);
  };
  const openGoal = (id: string) => { goalScroll.current = 0; setGoalId(id); };
  const closeGoal = () => {
    setGoalId(null);
    if (goalId) focusLost(goalId, goalId);
  };
  const closePart = async (card: BoardCard) => {
    // The closed part leaves the Board, and its panel with it.
    if (await actions.closePart(card)) focusLost(card.id, card.parentCardId);
  };
  const toggleGoal = (goalId: string) => setUnfolded((before) => {
    const next = new Set(before);
    if (!next.delete(goalId)) next.add(goalId);
    return next;
  });
  const clearForm = () => { todoForm.current += 1; typedTodo.current = null; setTodoStatus("typing"); };
  const startAdding = (followUp?: NewTodo) => {
    if (followUp) clearForm();
    if (followUp || !adding || goal) focusTodoForm.current = true;
    setAdding(followUp ?? adding ?? { title: "", botId: filterBot?.id ?? defaultTodoBotId(bots, readLastTodoBot()) });
    setGoalId(null);
  };
  const stopAdding = () => { clearForm(); setAdding(null); };
  const formInUse = Boolean(adding) && !goal;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isNewTodoKey(event) || openId || formInUse) return;
      event.preventDefault();
      startAdding();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  usePageRequest("new-todo", () => { if (!openId && !formInUse) startAdding(); });
  const chooseView = (next: BoardViewMode) => { setMode(next); writeBoardViewMode(next); };
  const empty = board.loaded && cards.length === 0 && !adding;
  const finished = doneTodayIn(top).length;
  const doneNote = allDone(top, board.cards, needs) && (
    <div data-board-all-done="" className="px-2 py-6 text-center">
      <SeiraCharacter state="happy" size={64} className="mx-auto mb-2" />
      <p className="text-balance text-[13px] text-ink-secondary">
        {finished === 0 ? t("board.allDone.none") : t(finished === 1 ? "board.allDone.one" : "board.allDone.other", { count: finished })}
      </p>
    </div>
  );
  const newTodoButton = (
    <button ref={newTodo} type="button" data-ui={ui("board.new-todo")} aria-expanded={Boolean(adding)} onClick={() => startAdding()} className="ui-button ui-button-primary ui-button-pill">
      <Plus size={14} strokeWidth={1.75} aria-hidden="true" />{t("board.newTodo")}
    </button>
  );
  const addRow = (
    <button type="button" data-board-add-row="" onClick={() => startAdding()} className="ui-button mb-3 w-full justify-start">
      <Plus size={14} strokeWidth={1.75} aria-hidden="true" />{t("board.addTodo")}
    </button>
  );
  const shownForm = todoForm.current;
  const whileShown = <T extends unknown[]>(run: (...args: T) => void) => (...args: T) => { if (todoForm.current === shownForm) run(...args); };
  const form = adding && <NewTodoForm key={`${adding.title}|${adding.botId}`} bots={menuBots} picker={picker} mustChoose={mustChoose} botId={adding.botId} title={adding.title} kept={typedTodo} wantsFocus={focusTodoForm} status={todoStatus} onStatus={whileShown(setTodoStatus)} onClose={whileShown(stopAdding)} />;

  const chooseBot = (card: BoardCard) => isOpenTodo(card) && (card.state === "unassigned" || !picker) ? (
    <TodoBotMenu label={t("board.todo.chooseBot")} summary={t("board.todo.chooseBot")} bots={menuBots} current={null} allowAny={false} caret={false}
      className="self-start" triggerClass="h-7 text-[12px]" onChoose={(botId) => void moveTodoCard(card, { botId }, board.cards, bots)} />
  ) : null;

  const partsOf = (card: BoardCard) => parts.get(card.id) ?? [];
  const rowOf = (card: BoardCard) => card.kind !== "goal" ? (
    <BoardCardButton key={card.id} card={card} bot={botOf(card)} fromBot={state.bots.find((bot) => bot.id === card.fromBotId)} closer={closerName(card, state.bots)} selected={openId === card.id}
      onOpen={() => openCard(card)} line={card.kind === "todo" ? todoLine(card, lineCtx) : waitLine(card, board.cards)} action={chooseBot(card)} />
  ) : narrow ? (
    <GoalLink key={card.id} card={card} parts={partsOf(card)} onOpen={() => openGoal(card.id)} />
  ) : (
    <GoalCard key={card.id} card={card} parts={partsOf(card)} cards={board.cards} bots={state.bots} openId={openId} onOpen={openCard} unfolded={unfolded.has(card.id)} onToggle={() => toggleGoal(card.id)} />
  );
  const body = !board.loaded && board.failed ? (
    <section role="alert" className="px-6 py-16 text-center">
      <p className="text-[14px] text-ink-secondary">{t("board.loadFailed")}</p>
      <button type="button" className="ui-button mt-4" onClick={() => void loadBoard()}>{t("board.retry")}</button>
    </section>
  ) : !board.loaded ? (
    <div aria-busy="true" className="grid flex-1 grid-cols-1 gap-4 px-4 sm:grid-cols-4 sm:px-6">
      {COLUMNS.map((column) => <div key={column.id} className="h-24 animate-pulse rounded-xl bg-inset motion-reduce:animate-none" />)}
    </div>
  ) : mode === "bybot" ? (
    <ByBotView cards={loose} allCards={board.cards} bots={bots} filter={filter} picker={picker} mustChoose={mustChoose} todos={todos} openId={openId} narrow={narrow} form={form} onOpen={openCard} />
  ) : empty ? (
    <section data-board-empty="" className="px-6 py-16 text-center">
      <SeiraCharacter state="sleep" size={96} className="mx-auto mb-2" />
      <p className="mx-auto max-w-sm text-[14px] leading-relaxed text-ink-secondary">{filterBot ? t("board.empty.bot", { bot: filterBot.name }) : t("board.empty")}</p>
      <div className="mt-4 flex justify-center">{newTodoButton}</div>
    </section>
  ) : goal ? (
    <GoalScreen card={goal} parts={partsOf(goal)} cards={board.cards} bots={state.bots} scroll={goalScroll} backRef={goalBack} onBack={closeGoal} onOpen={openCard} />
  ) : narrow ? (
    <BoardList cards={top} bots={state.bots} rowOf={rowOf} scroll={listScroll} adding={Boolean(adding)} todoTop={form ?? addRow} note={doneNote} />
  ) : (
    <div className="flex min-h-0 flex-1 gap-4 px-4 sm:px-6">
      {COLUMNS.map((column) => (
        <BoardColumn key={column.id} id={column.id} label={column.label} cards={cardsIn(top, column.id)} bots={state.bots} rowOf={rowOf}
          top={column.id === "todo" ? form ?? addRow : undefined} note={column.id === "needs-you" ? doneNote : undefined} />
      ))}
    </div>
  );

  const openTodo = open && isTodoCard(open) ? todos.get(open.todoId!) : undefined;
  return (
    <ToolPage label={t("board.title")}>
      {goal && <BackStep level={1} onBack={closeGoal} />}
      {goal && open && <BackStep level={2} onBack={closePanel} />}
      <ToolPageHeader phoneBack={false} backLabel={t("automations.back")} onBack={() => dispatch({ type: "showChat" })}>
        <h1 data-ui={ui("board.page")} className={TOOL_PAGE_TITLE}>{t("board.title")}</h1>
        {!goal && (
          <ToolPageActions>
            <div className="flex flex-wrap items-center justify-end gap-2">
            <PickerMenu bots={menuBots} picker={picker} choosesBot={todoState.choosesBot} />
            <BotMenu ui={ui("board.filter")} label={t("board.filter.label")} bots={bots} value={filter} onChange={setBoardFilter} allLabel={t("board.filter.all")}
              summary={<span className="min-w-0 truncate">{filterBot?.name ?? t("board.filter.all")}</span>} />
            <div data-ui={ui("board.view")} className="w-44">
              <Segmented attr="data-board-view" label={t("board.view.label")} value={mode} onChange={chooseView}
                options={[{ value: "columns", label: t("board.view.columns") }, { value: "bybot", label: t("board.view.byBot") }]} />
            </div>
            {!(empty && mode === "columns") && newTodoButton}
            </div>
          </ToolPageActions>
        )}
      </ToolPageHeader>
      <p role="status" aria-live="polite" className="px-4 text-[13px] text-ink-secondary empty:hidden sm:px-6">{actions.stopped ? t("board.stopped") : actions.moved ? t(actions.moved) : ""}</p>
      {board.loaded && board.comingUp && !goal && !(narrow && open) && (
        <ComingUpStrip comingUp={board.comingUp} more={board.comingUpMore} runsNow={board.runsNow} bots={state.bots} onOpenRun={actions.openConversation} />
      )}
      <div className="flex min-h-0 flex-1 pb-2 pt-1">
        {!(narrow && open) && <div className="flex min-h-0 min-w-0 flex-1 flex-col">{body}</div>}
        {open && openTodo && (
          <TodoPanel card={open} todo={openTodo} bots={bots} picker={picker} mustChoose={mustChoose} todos={todos} cards={board.cards} onClose={closePanel} onOpenConversation={() => actions.openConversation(open)}
            onStop={() => actions.stop(open)} onFollowUp={(draft) => { setOpenId(null); startAdding(draft); }} />
        )}
        {open && !openTodo && (
          <BoardPanel card={open} bot={botOf(open)} closer={closerName(open, state.bots)} moveFailed={actions.moveFailed === open.id} onClose={closePanel}
            onOpen={() => actions.openConversation(open)} onStop={() => actions.stop(open)} onMove={() => void actions.moveToDone(open)}
            cards={board.cards} onStart={() => void actions.startPart(open)} onClosePart={() => void closePart(open)} />
        )}
      </div>
    </ToolPage>
  );
}

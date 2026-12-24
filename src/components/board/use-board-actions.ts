import { useCallback, useEffect, useRef, useState } from "react";

import type { BoardCard, BoardColumn } from "../../../shared/board";
import type { LocaleKey } from "@/locales";
import { useShowThreads } from "@/lib/thread-preferences";
import { api } from "@/state/api";
import { loadBoard } from "@/state/board";
import { openThread, useStore } from "@/state/store";

export function useBoardActions() {
  const { state, dispatch } = useStore();
  const showThreads = useShowThreads();
  const [stopped, setStopped] = useState(false);
  const [moved, setMoved] = useState<LocaleKey | null>(null);
  const [moveFailed, setMoveFailed] = useState<string | null>(null);
  const reread = useRef(0);
  const changing = useRef(new Set<string>());
  useEffect(() => () => window.clearTimeout(reread.current), []);

  const openConversation = useCallback((card: Pick<BoardCard, "botId" | "threadId">) => {
    if (!card.threadId) return;
    openThread(dispatch, { botId: card.botId, threadId: card.threadId }, state, showThreads);
  }, [dispatch, state, showThreads]);

  const stop = useCallback((card: BoardCard) => {
    if (card.kind === "routine") dispatch({ type: "cancelRoutineRun", runId: card.id.replace(/^routine:/, "") });
    else if (card.groupId) dispatch({ type: "interruptGroup", groupId: card.groupId, threadId: card.threadId });
    else if (card.threadId) dispatch({ type: "interrupt", botId: card.botId, threadId: card.threadId });
    else return;
    setStopped(true);
    window.clearTimeout(reread.current);
    reread.current = window.setTimeout(() => void loadBoard({ background: true }), 600);
  }, [dispatch]);

  const change = useCallback(async (path: string, body: { cardId: string; column?: BoardColumn }, done: LocaleKey) => {
    if (changing.current.has(body.cardId)) return false;
    changing.current.add(body.cardId);
    setMoveFailed(null);
    try {
      try {
        await api(path, { method: "POST", body: JSON.stringify(body) });
      } catch {
        setMoveFailed(body.cardId);
        return false;
      }
      setMoved(done);
      // Until the Board is read again, the card still offers the change that was just made.
      await loadBoard({ background: true });
      return true;
    } finally {
      changing.current.delete(body.cardId);
    }
  }, []);
  const moveToDone = useCallback((card: BoardCard) => change("/api/board/close", { cardId: card.id }, "board.movedToDone"), [change]);
  /** Starts a hand-off that waited for work that was not done. */
  const startPart = useCallback((card: BoardCard) => change("/api/board/move", { cardId: card.id, column: "working" }, "board.waits.started"), [change]);
  const closePart = useCallback((card: BoardCard) => change("/api/board/close", { cardId: card.id }, "board.waits.closed"), [change]);

  return {
    openConversation, stop, stopped, clearStopped: () => setStopped(false),
    moveToDone, startPart, closePart, moved, clearMoved: () => setMoved(null), moveFailed,
  };
}

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KnowledgeTurn } from "../../shared/knowledge-activity";
import type { Bot } from "@/state/store";
import type { ActivityRow } from "@/lib/activity";
import { listenLiveFrames } from "@/lib/live-events";

/** `threadId` limits the rows to one thread; without it they cover every thread of the bot. */
export function useBotActivity(bot: Bot, limit: number, threadId?: string, inspect = false): {
  rows: ActivityRow[] | null;
  context: KnowledgeTurn[];
  revalidate: () => void;
  error: string | null;
  adminOnly: boolean;
  reload: () => Promise<void>;
  threadIds: Set<string>;
} {
  const [rows, setRows] = useState<ActivityRow[] | null>(null);
  const [context, setContext] = useState<KnowledgeTurn[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [adminOnly, setAdminOnly] = useState(false);
  const loadAbort = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    loadAbort.current?.abort();
    const controller = new AbortController();
    loadAbort.current = controller;
    try {
      const query = new URLSearchParams({ limit: String(limit) });
      if (threadId) query.set("threadId", threadId);
      if (inspect) query.set("context", "1");
      const res = await fetch(`/api/bots/${bot.id}/activity?${query}`, { signal: controller.signal });
      if (res.status === 403) {
        if (controller.signal.aborted) return;
        setAdminOnly(true);
        setRows(null);
        setContext([]);
        setError(null);
        return;
      }
      if (!res.ok) throw new Error(`${res.status}`);
      // SAFETY: the same-version harness's typed activity endpoint; malformed transport data is handled by catch.
      const next = (await res.json()) as { rows: ActivityRow[]; context?: KnowledgeTurn[] };
      if (controller.signal.aborted) return;
      setRows(next.rows);
      setContext(inspect ? next.context ?? [] : []);
      setError(null);
      setAdminOnly(false);
    } catch (e) {
      if (controller.signal.aborted) return;
      setRows(null);
      setContext([]);
      setAdminOnly(false);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (loadAbort.current === controller) loadAbort.current = null;
    }
  }, [bot.id, limit, threadId, inspect]);

  const invalidate = useCallback(() => {
    loadAbort.current?.abort();
    // Drop the old viewer's data immediately, retaining only the turn controls for keyboard focus.
    setContext((turns) => turns.length && turns[0]!.skills.length
      ? turns.map(({ threadId, turnId, at }) => ({ threadId, turnId, at, skills: [] }))
      : turns);
  }, []);
  const revalidate = useCallback(() => {
    invalidate();
    void load();
  }, [invalidate, load]);

  const threadKey = threadId ?? [bot.threadId, ...(bot.tasks ?? []).map((task) => task.threadId)].join("\n");
  const threadIds = useMemo(() => new Set(threadKey.split("\n")), [threadKey]);
  useLayoutEffect(() => {
    setRows(null);
    setContext([]);
    setError(null);
    setAdminOnly(false);
  }, [load]);
  useLayoutEffect(() => {
    revalidate();
    return () => loadAbort.current?.abort();
  }, [revalidate, threadIds]);

  useEffect(() => {
    let settle: number | undefined;
    const settled = () => {
      settle = undefined;
      void load();
    };
    const stopLive = listenLiveFrames({
      onMissedFrames: revalidate,
      onFrame: (frame) => {
        if (inspect && (frame.kind === "config" || frame.kind === "sections"
          || (frame.kind === "bot" && frame.bot.id === bot.id)
          || (frame.kind === "bot.deleted" && frame.botId === bot.id))) {
          invalidate();
          settle ??= window.setTimeout(settled, 400);
          return;
        }
        if (frame.kind !== "runtime") return;
        const runtime = frame.event;
        if (!threadIds.has(runtime.threadId)) return;
        if (
          runtime.type === "turn.completed" ||
          runtime.type === "runtime.error" ||
          runtime.type === "request.opened" ||
          runtime.type === "request.resolved" ||
          runtime.type === "item.completed"
        ) {
          window.clearTimeout(settle);
          settle = window.setTimeout(settled, 400);
        }
      },
    });
    return () => {
      stopLive();
      window.clearTimeout(settle);
    };
  }, [bot.id, threadIds, inspect, load, invalidate, revalidate]);

  return { rows, context, revalidate, error, adminOnly, reload: load, threadIds };
}

// The engines' usage limits and the automations that wait for them to reset. All five need admin scope
// (request-auth's default):
//   GET  /api/limit-resets              each engine's limit: how full, when it resets, whether it refuses work
//   POST /api/limit-resets/continue     {botId, threadId}: the stopped turn's "Continue when your limit resets"
//   POST /api/limit-resets/after-reset  {routineId, engine}: move only that automation's next run past the reset
//   POST /api/limit-resets/release      {engine}: "Try again now", end the engine's limit hold at once
//   POST /api/limit-resets/use-saved    {engine, botId?, threadId?}: spend one saved reset, which can't be undone; the
//                                       conversation it was asked from carries on first
import { AFTER_RESET_MS, type ResetUseReport } from "../../shared/limit-reset.ts";
import { limitContinuation, waitingContinuation } from "../limit-continuations.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { LimitResetClock } from "../limit-resets.ts";
import type { RoutineRequestService } from "../routine-requests.ts";
import type { RoutineManager } from "../routines.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { publicErrorText } from "../public-error.ts";

export interface LimitResetRouteDeps {
  clock: LimitResetClock;
  /** Reads each account's saved resets again when they are older than `maxAgeMs`. */
  refreshSavedResets?(maxAgeMs?: number): Promise<void>;
  /** Null where this caller may not spend one. */
  useSavedReset?(auth: RequestAuth, engine: string, conversation: { botId: string; threadId: string } | null): Promise<ResetUseReport> | null;
  now?: () => number;
  routines: RoutineManager;
  requests: Pick<RoutineRequestService, "submit">;
  /** The conversation's title, or null when the bot has no such conversation. */
  threadTitle(botId: string, threadId: string): string | null;
  /** The engine this conversation runs on now. */
  threadEngine(botId: string, threadId: string): string | undefined;
  engineName(engine: string): string;
  /** The automation the button made, for whoever's it is (a Cloud home's authors). */
  created?(routineId: string, auth: RequestAuth): void;
}

const text = (value: unknown, max: number) => typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;
// Ids are taken exactly as sent: the visibility checks before this route (a team phone, the relay) look at the raw id,
// so a padded id that only matched after trimming would reach a conversation those checks never saw.
const exactId = (value: unknown) => typeof value === "string" && value && value.length <= 128 && value === value.trim() ? value : null;

export function createLimitResetRoutes(deps: LimitResetRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (path === "/api/limit-resets" && method === "GET") {
      res.setHeader("cache-control", "no-store");
      const asked = url.searchParams.get("refresh") === "1";
      const fresh = deps.clock.ensureFresh(), resets = deps.refreshSavedResets?.(asked ? 0 : undefined);
      if (asked || deps.clock.report().checkedAt === 0) await fresh;
      if (asked) await resets;
      return json(res, 200, deps.clock.report());
    }
    if (path === "/api/limit-resets/release" && method === "POST") {
      const body = await readBody(req, 4096) as Record<string, unknown> | null;
      const engine = exactId(body?.engine);
      if (!engine) return json(res, 400, { error: "engine is required" });
      deps.clock.release(engine);
      return json(res, 200, deps.clock.report());
    }
    if (path === "/api/limit-resets/use-saved" && method === "POST") {
      const body = await readBody(req, 4096) as Record<string, unknown> | null;
      const engine = exactId(body?.engine), botId = exactId(body?.botId), threadId = exactId(body?.threadId);
      if (!engine) return json(res, 400, { error: "engine is required" });
      const asked = body?.botId !== undefined || body?.threadId !== undefined;
      if (asked && (!botId || !threadId || deps.threadTitle(botId, threadId) === null)) return json(res, 404, { error: "no such conversation" });
      const used = deps.useSavedReset?.(auth, engine, botId && threadId ? { botId, threadId } : null);
      if (!used) return json(res, 403, { error: "Only the owner or an admin can use a saved reset." });
      const report = await used;
      return json(res, 200, { ...report, limits: deps.clock.report() });
    }
    if (path === "/api/limit-resets/continue" && method === "POST") {
      const body = await readBody(req, 4096) as Record<string, unknown> | null;
      const botId = exactId(body?.botId), threadId = exactId(body?.threadId);
      if (!botId || !threadId) return json(res, 400, { error: "botId and threadId are required" });
      const title = deps.threadTitle(botId, threadId);
      if (title === null) return json(res, 404, { error: "no such conversation" });
      const existing = waitingContinuation(deps.routines.listRoutines(), { botId, threadId });
      if (existing) return json(res, 200, { routine: existing });
      const engine = deps.threadEngine(botId, threadId);
      if (!engine) return json(res, 409, { error: "This conversation has no engine to wait for." });
      try {
        const submitted = await deps.requests.submit({ botId, threadId, proposal: { action: "create", routine: limitContinuation(title, { id: engine, name: deps.engineName(engine) }) } });
        const routineId = submitted.result?.resultId;
        const routine = routineId ? deps.routines.listRoutines().find((candidate) => candidate.id === routineId) : undefined;
        if (routine) deps.created?.(routine.id, auth);
        return json(res, 201, { routine, messageId: submitted.messageId });
      } catch (error) {
        const status = (error as { status?: unknown }).status;
        return json(res, typeof status === "number" ? status : 400, { error: publicErrorText(error, "POST limit reset routine", "The routine could not be made.") });
      }
    }
    if (path === "/api/limit-resets/after-reset" && method === "POST") {
      const body = await readBody(req, 4096) as Record<string, unknown> | null;
      const routineId = text(body?.routineId, 200), engine = text(body?.engine, 128);
      if (!routineId || !engine) return json(res, 400, { error: "routineId and engine are required" });
      const reset = deps.clock.resetAt(engine);
      if (reset === null) return json(res, 409, { error: "That limit's reset time is not known yet." });
      const routine = deps.routines.deferNextRun(routineId, Math.max(reset + AFTER_RESET_MS, (deps.now ?? Date.now)()), reset + AFTER_RESET_MS);
      return routine ? json(res, 200, { routine }) : json(res, 404, { error: "no such automation" });
    }
    return PASS;
  };
}

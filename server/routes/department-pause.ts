// Pausing one department, the one pause a paired phone may make through the companion: GET what the caller sees of what is
// paused; POST {name, paused}. It pauses no single bot and never every bot. Admin-scope routes, like /api/paused.
import { z } from "zod";

import type { VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRegistry } from "../sessions.ts";
import type { Store } from "../store.ts";
import { userError } from "../user-errors.ts";
import { applyPause, type BotHoldRouteDeps } from "./bot-holds.ts";
import { departmentInView } from "./department-in-view.ts";
import { companionAccessCurrent, fromPairedDevice } from "./paired-device.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface DepartmentPauseRouteDeps extends Pick<BotHoldRouteDeps, "holds" | "stop" | "audit"> {
  store: Pick<Store, "bots" | "groups" | "sections">;
  sessions: Pick<SessionRegistry, "isLive">;
  visibleFor(auth: RequestAuth): Pick<VisibleSet, "bot" | "group" | "sections">;
}

const body = z.object({ name: z.string().trim().min(1).max(200), paused: z.boolean() }).strict();

export function createDepartmentPauseRoutes(deps: DepartmentPauseRouteDeps): RouteHandler {
  const { holds, store } = deps;
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/sidebar-sections/paused" || (method !== "GET" && method !== "POST")) return PASS;

    const mayName = (section: string) => fromPairedDevice(req, auth)
      ? departmentInView(store, deps.visibleFor(auth), section)
      : store.sections.includes(section);
    /** Security invariant: names no bot the caller does not see, and no department they could not pause here. */
    const view = () => {
      const visible = deps.visibleFor(auth);
      const shown = new Set(store.bots.filter((bot) => !bot.hidden && !bot.movedTo && visible.bot(bot.id)).map((bot) => bot.id));
      const state = holds.state();
      return {
        departments: state.departments.filter(mayName),
        bots: state.bots.filter((id) => shown.has(id)),
        heldBots: holds.heldBots().filter((id) => shown.has(id)),
        all: state.all === true,
      };
    };
    const accessEnded = () => (auth.kind === "session" && !deps.sessions.isLive(auth.session.id)) || !companionAccessCurrent(req, auth);
    const ended = () => json(res, 401, { error: "unauthorized: this session has expired or was revoked" });

    if (method === "GET") return void json(res, 200, view());

    const sent = await readBody(req, 4_096).catch(() => null);
    if (accessEnded()) return void ended();
    const parsed = body.safeParse(sent);
    if (!parsed.success) return void json(res, 400, { error: "Send the department's name and paused (true or false)." });
    const { name, paused } = parsed.data;
    if (!mayName(name)) return void json(res, 404, userError("serverError.department.notFound"));
    const { stopped, mayStillRun } = await applyPause(deps, { kind: "department", id: name, name, paused }, auth, req);
    // Stopping takes time, and access can end meanwhile: the pause stays, its answer is for nobody.
    if (accessEnded()) return void ended();
    json(res, 200, { ...view(), stopped, mayStillRun });
  };
}

import { z } from "zod";

import type { WireBot } from "../../shared/wire.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRegistry } from "../sessions.ts";
import { sectionKey, type BotRecord, type Store } from "../store.ts";
import { companionAccessCurrent, fromPairedDevice } from "./paired-device.ts";
import { USER_ERROR, userError, type UserErrorKey } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

const STORE_REFUSALS: readonly UserErrorKey[] = ["serverError.department.notFound", "serverError.department.nameRule",
  "serverError.department.duplicate", "serverError.department.renameBusy", "serverError.department.emptyFirst", "serverError.department.deleteBusy", "serverError.department.generalChief"];

export function storeRefusal(error: string): { error: string; errorKey?: UserErrorKey } {
  const key = STORE_REFUSALS.find((candidate) => USER_ERROR[candidate] === error);
  return key ? userError(key) : { error };
}

export interface SidebarSectionRouteDeps {
  store: Store;
  sessions: Pick<SessionRegistry, "isLive">;
  maxBots: number;
  assertComputerChangeIdle(before: BotRecord, after: BotRecord): void;
  wireBot(bot: BotRecord): WireBot;
  /** Filing the bot under `section` (undefined: no department) gives it other folder access than it has now. */
  folderAccessChanges(botId: string, section: string | undefined): boolean;
  renameChangesFolders(from: string, to: string): boolean;
  visibleFor(auth: RequestAuth): Pick<VisibleSet, "bot" | "group" | "sections">;
  /** A department was renamed (`to`) or deleted (null): what is kept about it by name follows. */
  renamed?(from: string, to: string | null): void;
}

export function createSidebarSectionRoutes(deps: SidebarSectionRouteDeps): RouteHandler {
  const { store, assertComputerChangeIdle, wireBot } = deps;
  const MAX_WORKSPACE_BOTS = deps.maxBots;
  const createSidebarSectionSchema = z.object({
    name: z.string(),
    botIds: z.array(z.string().regex(/^[\w-]+$/)).max(MAX_WORKSPACE_BOTS).default([]),
  }).strict();

  const movesFolders = (moves: ReadonlyArray<readonly [string[], string | undefined]>) =>
    moves.some(([ids, section]) => ids.some((id) => store.bot(id) && deps.folderAccessChanges(id, section)));

  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (path === "/api/sidebar-sections" && method === "GET") {
      return json(res, 200, { sections: store.sections });
    }
    if (path === "/api/sidebar-sections" && (method === "PATCH" || method === "DELETE")) {
      const section = url.searchParams.get("section")?.trim();
      if (!section) return json(res, 400, { error: "Choose a named department" });
      if (method === "DELETE" && fromPairedDevice(req, auth)
        && store.bots.some((bot) => sectionKey(bot.section) === section && deps.folderAccessChanges(bot.id, undefined))) {
        return json(res, 403, userError("serverError.department.moveChangesFolders"));
      }
      let nextName: string | null = null;
      if (method === "PATCH") {
        const body = await readBody(req);
        if ((auth.kind === "session" && !deps.sessions.isLive(auth.session.id)) || !companionAccessCurrent(req, auth)) {
          return json(res, 401, { error: "unauthorized: this session has expired or was revoked" });
        }
        const parsed = z.object({ name: z.string().trim().min(1).max(60) }).strict().safeParse(body);
        if (!parsed.success) return json(res, 400, userError("serverError.department.nameLength"));
        nextName = parsed.data.name;
        if (fromPairedDevice(req, auth)) {
          const visible = deps.visibleFor(auth);
          const sections = store.sections;
          const unseenBot = store.bots.some((bot) =>
            (sectionKey(bot.section) === section || bot.managedSections?.some((name) => sectionKey(name) === section))
            && (bot.hidden || bot.movedTo || !visible.bot(bot.id)));
          const unseenGroup = store.groups.some((group) => sectionKey(group.section) === section && !visible.group(group.id));
          if (unseenBot || unseenGroup || !visible.sections(sections).includes(section)) {
            return json(res, 404, userError("serverError.department.notFound"));
          }
          if (!sections.includes(nextName) && deps.renameChangesFolders(section, nextName)) {
            return json(res, 403, userError("serverError.department.moveChangesFolders"));
          }
        }
      }
      const error = nextName === null ? store.deleteSection(section) : store.renameSection(section, nextName);
      if (error) return json(res, error === "No such department" ? 404 : 409, storeRefusal(error));
      deps.renamed?.(section, nextName);
      return json(res, 200, { sections: store.sections });
    }
    if (method === "PUT" && path === "/api/sidebar-sections") {
      const section = url.searchParams.get("section")?.trim();
      if (!section || !store.sections.includes(section)) return json(res, 404, userError("serverError.department.notFound"));
      const ids = z.array(z.string().regex(/^[\w-]+$/)).max(MAX_WORKSPACE_BOTS);
      const parsed = z.object({ addBotIds: ids, removeBotIds: ids }).strict().safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "Provide addBotIds and removeBotIds" });
      const moves = [[parsed.data.addBotIds, section], [parsed.data.removeBotIds, undefined]] as const;
      if (fromPairedDevice(req, auth) && movesFolders(moves)) return json(res, 403, userError("serverError.department.moveChangesFolders"));
      for (const [botIds, destination] of moves) {
        for (const id of botIds) {
          const bot = store.bot(id);
          if (bot) assertComputerChangeIdle(bot, { ...bot, section: destination });
        }
      }
      const result = store.updateTeamMembers(section, parsed.data.addBotIds, parsed.data.removeBotIds);
      if (!result.ok) return json(res, result.reason === "unavailable" ? 404 : 409, result.reason === "chief-conflict" ? userError("serverError.department.moveChiefConflict")
          : result.reason === "membership-changed" ? userError("serverError.department.membershipChanged")
          : { error: "One or more bots are unavailable" });
      return json(res, 200, { sections: store.sections, bots: result.bots.map(wireBot) });
    }
    if (method === "POST" && path === "/api/sidebar-sections") {
      const parsed = createSidebarSectionSchema.safeParse(await readBody(req));
      if (!parsed.success) {
        return json(res, 400, { error: "Provide a department name and up to 100 valid botIds" });
      }
      const name = parsed.data.name.trim();
      if (name.length > 60) {
        return json(res, 400, { error: "name must be at most 60 characters" });
      }
      const botIds = [...new Set(parsed.data.botIds)];
      if (!name && !botIds.length) return json(res, 400, { error: "Department name is required" });
      if (fromPairedDevice(req, auth) && movesFolders([[botIds, name || undefined]])) return json(res, 403, userError("serverError.department.moveChangesFolders"));
      for (const botId of botIds) {
        const bot = store.bot(botId);
        if (bot) assertComputerChangeIdle(bot, { ...bot, section: name || undefined });
      }
      const result = store.setBotsSection(botIds, name);
      if (!result.ok) {
        if (result.reason === "chief-conflict") {
          return json(res, 409, {
            ...userError("serverError.department.oneChief"),
          });
        }
        return json(res, 404, { error: "one or more bots are unavailable" });
      }
      return json(res, 200, { section: name, sections: store.sections, bots: result.bots.map(wireBot) });
    }
    return PASS;
  };
}

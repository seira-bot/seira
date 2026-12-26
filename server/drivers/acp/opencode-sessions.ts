// OpenCode 2's own sessions. Its tools start them, move them and plan their runs, each in a folder of its own, where other
// settings count and where Seira shows no question. A turn that asks or that limits its folders goes on without these tools.
import { devNull } from "node:os";
import { basename, join } from "node:path";

import type { Rule } from "./opencode-patterns.ts";
import { object, realFolder } from "./opencode-settings.ts";
import { SessionNotForThisTurn } from "./session-setup.ts";

/** The built-in plugins with these tools (2.2.5, 2.5.1, 2.6.7). No permission rule brings back a tool whose plugin is off. */
export const SESSION_PLUGINS_OFF = ["tools", "tool.cross-session", "tool.session-interrupt", "tool.session-search", "tool.automation", "tool.schedule", "tool.cd"].map((name) => `-opencode.${name}`);
/** OpenCode's name for its own tools, so that one which a later version adds stays out too. */
export const OWN_TOOLS: Rule = { action: "opencode_*", resource: "*", effect: "deny" };
/** These read what the bot's MCP servers offer, so they stay as the settings have them. */
export const RESOURCE_TOOLS = ["opencode_list_mcp_resources", "opencode_read_mcp_resource"];

/** Which earlier session a turn goes on with: any, for a turn with these tools; one that works in the turn's folder; or only
 * one of those that no turn with these tools has used. After such a turn was stopped or failed, a session can have a move
 * ahead of it that it makes at its next prompt (2.2.5, 2.5.1, 2.6.7). */
export type EarlierSessions = "any" | "here" | "unmoved";

/** OpenCode keeps the extra folders of a session with it, as the last session/new or session/load gave them. These names, which
 * are no folders, mark a session that no turn with these tools has used, and one whose last turn had them. */
const UNMOVED = ".seira-unmoved", MOVABLE = ".seira-movable";

/** What a session gets with the turn's folder. OpenCode takes no extra folder with a `*` or `?` in its path, and allows what is
 * in one, so the mark is in the working folder or where no folder can be. */
export const openCodeSessionParams = (earlier: EarlierSessions | undefined, cwd: string): { additionalDirectories?: string[] } =>
  earlier ? { additionalDirectories: [join(/[*?]/u.test(cwd) ? devNull : cwd, earlier === "any" ? MOVABLE : UNMOVED)] } : {};

/** Refuses an earlier session that the turn must not go on with, and keeps the mark away from one that has none.
 * `ended`: its last turn is known to have ended by itself. */
export async function acceptOpenCodeSession(session: { sessionId: string; cwd: string; ended: boolean }, earlier: EarlierSessions | undefined,
  ask: (method: string, params: unknown) => Promise<unknown>): Promise<{ additionalDirectories?: string[] }> {
  if (!earlier || earlier === "any") return {};
  for (let cursor: unknown; ;) {
    const page = object(await ask("session/list", cursor ? { cursor } : {}));
    const found = (Array.isArray(page?.sessions) ? page.sessions : []).map(object).find((one) => one?.sessionId === session.sessionId);
    const { cwd, additionalDirectories: extra } = found ?? {};
    if (typeof cwd === "string" && realFolder(cwd) === realFolder(session.cwd)) {
      const marks = (Array.isArray(extra) ? extra : []).map((folder) => basename(String(folder)));
      if (marks.includes(UNMOVED)) return {};
      if (earlier === "here" && (session.ended || !marks.includes(MOVABLE))) return { additionalDirectories: [] };
    }
    if (found) throw new SessionNotForThisTurn("This OpenCode session can work in another folder.");
    if (!page?.nextCursor || page.nextCursor === cursor) throw new Error("OpenCode does not have this session.");
    cursor = page.nextCursor;
  }
}

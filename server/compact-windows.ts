// The one decision for a bot's folders on a turn and the compaction window that follows from them, so the window the
// Claude CLI is launched with and the window Seira plans its own summaries around cannot drift apart.
import { autoCompactWindow } from "./drivers/claude.ts";
import type { TurnFolders } from "./folder-access.ts";

export interface CompactWindows {
  /** The folders a turn of `botId` in `threadId` gets (none when the turn is confined), remembered for its window. */
  turnFolders(botId: string, threadId: string, confined?: boolean): TurnFolders | null;
  /** Where Claude Code compacts this bot's session in this thread, in tokens; NaN for "auto", 0 for "off". */
  nativeAt(env: NodeJS.ProcessEnv, botId: string, threadId: string): number;
}

export function createCompactWindows(deps: { forTurn(botId: string): TurnFolders | null; max?: number }): CompactWindows {
  const max = deps.max ?? 5_000;
  const withFolders = new Map<string, boolean>();
  const key = (botId: string, threadId: string) => `${botId}\n${threadId}`;
  const hasGrants = (folders: TurnFolders | null) => (folders?.grants.length ?? 0) > 0;
  return {
    turnFolders(botId, threadId, confined = false) {
      const folders = confined ? null : deps.forTurn(botId);
      const at = key(botId, threadId);
      withFolders.delete(at);
      withFolders.set(at, hasGrants(folders));
      if (withFolders.size > max) withFolders.delete(withFolders.keys().next().value!);
      return folders;
    },
    // Before the thread's first turn since start, the bot's own folders stand in for the turn's.
    nativeAt(env, botId, threadId) {
      return Number(autoCompactWindow(env, withFolders.get(key(botId, threadId)) ?? hasGrants(deps.forTurn(botId))));
    },
  };
}

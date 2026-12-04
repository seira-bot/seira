import type { DepartmentFolders } from "./department-folders.ts";
import { type EffectiveFolderAccess, effectiveFolderAccess, type FolderAccess, folderAccessShape, resolveGrantsForTurn, type TurnFolders } from "./folder-access.ts";
import { sectionKey } from "./store.ts";

export interface BotFolders {
  /** The bot's folders with their source, or null for an unknown bot. */
  effective(botId: string): EffectiveFolderAccess | null;
  /** The folders a turn of this bot may use now, checked again on disk; null when the bot has no folder setting. */
  forTurn(botId: string): TurnFolders | null;
  /** True when filing the bot under `section` (undefined: no department) gives it other folder access than it has now. */
  changesOnMove(botId: string, section: string | undefined): boolean;
}

export interface BotFoldersDeps {
  bot(botId: string): { folderAccess?: FolderAccess; section?: string } | null | undefined;
  departments: Pick<DepartmentFolders, "get">;
  dataDir: string;
  log?: (line: string) => void;
}

export function createBotFolders(deps: BotFoldersDeps): BotFolders {
  const inSection = (botId: string, sectionName: string | undefined): EffectiveFolderAccess | null => {
    const bot = deps.bot(botId);
    if (!bot) return null;
    const section = sectionKey(sectionName);
    return effectiveFolderAccess(bot.folderAccess, section ? { name: section, access: deps.departments.get(section) } : null);
  };
  const effective = (botId: string): EffectiveFolderAccess | null => inSection(botId, deps.bot(botId)?.section);
  return {
    effective,
    changesOnMove: (botId, section) => {
      const now = effective(botId), next = inSection(botId, section);
      return now !== null && next !== null && folderAccessShape(now) !== folderAccessShape(next);
    },
    forTurn: (botId) => {
      const access = effective(botId);
      return access ? resolveGrantsForTurn(access, { dataDir: deps.dataDir, log: deps.log }) : null;
    },
  };
}

import type { Bot } from "@/state/store";
import { shortcutLetter } from "@/lib/keyboard-shortcuts";
import { readSingleKeyShortcuts } from "@/lib/single-key-shortcuts";

const KEY = "seira.board.lastTodoBot";

export function chiefFirst<T extends Pick<Bot, "chiefOfStaff">>(bots: readonly T[]): T[] {
  return [...bots.filter((bot) => bot.chiefOfStaff), ...bots.filter((bot) => !bot.chiefOfStaff)];
}

export function readLastTodoBot(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function writeLastTodoBot(botId: string): void {
  try {
    localStorage.setItem(KEY, botId);
  } catch {
    /* The choice only lasts for this visit. */
  }
}

/** The bot a new todo starts with: the Chief, else the bot used last, else the first bot. */
export function defaultTodoBotId(bots: readonly Pick<Bot, "id" | "chiefOfStaff">[], lastUsed: string | null): string | null {
  return (bots.find((bot) => bot.chiefOfStaff) ?? bots.find((bot) => bot.id === lastUsed) ?? bots[0])?.id ?? null;
}

/** The Board key for a new todo: a plain N, outside a field or a dialog, while single-key shortcuts are on. */
export function isNewTodoKey(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.repeat || shortcutLetter(event) !== "n") return false;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || !readSingleKeyShortcuts()) return false;
  const target = event.target;
  return !(target instanceof HTMLElement && (
    target.isContentEditable || target.closest("input, textarea, select, dialog, [role=dialog], [role=menu]")
  ));
}

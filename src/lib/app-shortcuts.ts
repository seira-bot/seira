import { botCycleStep, shortcutDigit, shortcutLetter } from "./keyboard-shortcuts";
import { nextShortcutBot } from "./sidebar-shortcut-order";

export type AppShortcut<B> =
  | { kind: "newBot" }
  | { kind: "newTask"; botId: string }
  | { kind: "openBot"; bot: B }
  | { kind: "swallow" };

type AppShortcutEvent = {
  metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; repeat: boolean;
  key: string; code?: string; getModifierState?: (key: string) => boolean;
};

export type AppShortcutState<B extends { id: string }> = {
  bots: readonly B[];
  selectedId: string | null | undefined;
  selected: (B & { yourAccess?: string }) | undefined;
};

/** What a window-level Ctrl/⌘ key does: null leaves the event alone, so a key that types text is never taken. */
export function appShortcut<B extends { id: string }>(event: AppShortcutEvent, state: AppShortcutState<B>): AppShortcut<B> | null {
  if (!(event.metaKey || event.ctrlKey)) return null;
  const step = event.shiftKey ? botCycleStep(event) : null;
  if (shortcutLetter(event) === "n" && !event.altKey) {
    if (!event.shiftKey) return { kind: "newBot" };
    const { selected } = state;
    return !event.repeat && selected && selected.yourAccess !== "view" ? { kind: "newTask", botId: selected.id } : { kind: "swallow" };
  }
  const digit = shortcutDigit(event);
  if (digit !== null) {
    const bot = state.bots[digit - 1];
    return bot ? { kind: "openBot", bot } : null;
  }
  if (step !== null) {
    const bot = nextShortcutBot(state.bots, state.selectedId, step);
    return bot ? { kind: "openBot", bot } : null;
  }
  return null;
}

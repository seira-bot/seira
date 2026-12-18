import { SHARED_CHAT_TITLE } from "../../shared/wire";
import { t } from "./i18n";

const UNTITLED_FORK = "New fork";
const UNTITLED_TITLES: ReadonlySet<string> = new Set(["New thread", "New task", "Untitled chat"]);

export function isUntitledTaskTitle(title: string | undefined): boolean {
  return title !== undefined && UNTITLED_TITLES.has(title);
}

/** Localize the factory title while preserving titles chosen by the user. */
export function localizedTaskTitle(title: string): string {
  if (title === SHARED_CHAT_TITLE) return t("task.sharedChat");
  if (title === UNTITLED_FORK) return t("chat.fork.newFork");
  return isUntitledTaskTitle(title) ? t("task.newShort") : title;
}

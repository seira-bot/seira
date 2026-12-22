import { useMemo } from "react";

import type { SuggestedReply } from "../../packages/phone-protocol/src/suggested-replies";
import { t } from "@/lib/i18n";

interface SuggestionLine {
  role: "bot" | "user";
  kind: string;
  suggestedReplies?: SuggestedReply[];
}

/** The messages the composer may offer, most likely first: the chips on the chat's last text line, when that line is the
 * bot's finished reply and the bot is not working. */
export function ghostChoices(messages: readonly SuggestionLine[] | undefined, busy: boolean): string[] {
  if (busy || !messages) return [];
  const last = messages.findLast((message) => message.kind === "text");
  if (!last || last.role !== "bot") return [];
  return (last.suggestedReplies ?? []).map((reply) => reply.prompt);
}

type GhostKey = Pick<KeyboardEvent, "key" | "shiftKey" | "ctrlKey" | "metaKey" | "altKey">;

/** The draft a key puts in the composer, or `null` when the key is not for the suggestion. Tab or → in an empty composer
 * takes the first choice; Tab over a draft that is one of the choices takes the next. Nothing is ever sent. */
export function ghostKeyResult(event: GhostKey, text: string, choices: readonly string[]): string | null {
  if (choices.length === 0 || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return null;
  if (text === "") return event.key === "Tab" || event.key === "ArrowRight" ? choices[0]! : null;
  if (event.key !== "Tab" || choices.length < 2) return null;
  const at = choices.indexOf(text);
  return at < 0 ? null : choices[(at + 1) % choices.length]!;
}

/** The composer's next-message suggestion: `placeholder` shows the first choice in an empty field, and `keyDown` puts a
 * choice in the field through `apply` and reports whether it took the key. */
export function useGhostSuggestion(messages: readonly SuggestionLine[] | undefined, busy: boolean) {
  const choices = useMemo(() => ghostChoices(messages, busy), [messages, busy]);
  return {
    placeholder: choices.length ? t("composer.suggestion.placeholder", { suggestion: choices[0]! }) : undefined,
    keyDown(event: GhostKey & { preventDefault(): void }, text: string, apply: (next: string) => void): boolean {
      const next = ghostKeyResult(event, text, choices);
      if (next === null) return false;
      event.preventDefault();
      apply(next);
      return true;
    },
  };
}

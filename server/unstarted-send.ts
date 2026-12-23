import type { ResolvedSender } from "../shared/wire.ts";
import type { HandoffView } from "./coordinator.ts";
import type { Message, Store } from "./store.ts";

export interface UnstartedSendCheck {
  message: Message;
  /** The conversation's messages, oldest first. */
  messages: readonly Message[];
  /** The work the coordinator recorded in the conversation. */
  work: readonly Pick<HandoffView, "createdAt">[];
  /** A run that has not recorded its work yet, such as a room that waits for a busy member. */
  starting: boolean;
  /** Who resends it, and how: the turn takes its authority from them, so they must be the ones who sent it. */
  sender?: ResolvedSender;
  via?: Message["via"];
}

/**
 * A resend found its message saved, but the server stopped before the turn for it began: nothing answers it, and nothing
 * will. The caller then starts that turn on the saved message instead of only repeating the receipt.
 *
 * The send that saved the message marked it `turnOwed`. A line that needs no turn (an answer to a card, a typed stop, a
 * steered or queued line) has no mark. Work recorded since the message means that a turn already read it. After a newer
 * line of a person it is false too: a room turn answers the newest line, with the authority of whoever wrote that one.
 */
export function savedWithoutTurn({ message, messages, work, starting, sender, via }: UnstartedSendCheck): boolean {
  if (!message.turnOwed || message.requestCancelled || message.requestPending === false || starting) return false;
  if (message.sender?.id !== sender?.id || message.via !== via) return false;
  if (!sender?.id && message.sender?.name !== sender?.name) return false;
  if (messages.slice(messages.findIndex((other) => other.id === message.id) + 1).some((other) => other.role === "user")) return false;
  return !work.some((node) => node.createdAt >= message.at);
}

/** The run for the message ended, was stopped, or was not needed: a resend must not start it again. */
export function settleTurnOwed(store: Pick<Store, "patchMessage">, threadId: string, message: Message): void {
  if (message.turnOwed) store.patchMessage(threadId, message.id, { turnOwed: undefined });
}

/** The line as a receipt shows it. The mark goes away when the run ends, and a repeated receipt must equal the first one. */
export function receiptLine(message: Message): Message {
  const { turnOwed: _turnOwed, ...line } = message;
  return line;
}

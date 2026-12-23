import type { ResolvedSender } from "../shared/wire.ts";
import type { HandoffView } from "./coordinator.ts";
import type { Message } from "./store.ts";

export interface UnstartedSendCheck {
  message: Message;
  /** The conversation's messages, oldest first. */
  messages: readonly Message[];
  /** The work the coordinator recorded for this conversation since the message. */
  work: readonly Pick<HandoffView, "createdAt">[];
  /** A turn runs in the conversation now. */
  working: boolean;
  /** Who resends it, and how: the turn takes its authority from them, so they must be the ones who sent it. */
  sender?: ResolvedSender;
  via?: Message["via"];
  /** When this server process started (epoch ms). */
  startedAt?: number;
}

/**
 * A resend found its message saved, but the server stopped before the turn for it began: nothing answers it, and nothing
 * will. The caller then starts that turn on the saved message instead of only repeating the receipt.
 *
 * When a trace of the turn exists the answer is false: a turn that ran must never run twice. A message this process
 * saved is never unstarted, because its own request starts the turn or reports why it did not. A queued message has a
 * saved queue row, which the start of the server settles.
 */
export function savedWithoutTurn(check: UnstartedSendCheck): boolean {
  const { message, sender, via, startedAt = performance.timeOrigin } = check;
  if (message.at >= startedAt || check.working) return false;
  if (message.steered || message.queueId || message.requestCancelled || message.requestPending === false) return false;
  if (message.sender?.id !== sender?.id || message.via !== via) return false;
  if (!sender?.id && message.sender?.name !== sender?.name) return false;
  if (check.messages.at(-1)?.id !== message.id) return false;
  return !check.work.some((node) => node.createdAt >= message.at);
}
